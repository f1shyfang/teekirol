import {
  bodyTextSchema,
  caseStatusSchema,
  digestSchema,
  channelSchema,
  explanationSchema,
  moneySchema,
  operationStatusDetailSchema,
  operationStatusSchema,
  shortTextSchema,
  timestampSchema,
  uuidSchema,
  verificationStatusSchema,
  workflowSchema,
  WORKFLOW_RESOURCE_TYPE,
  actionKindSchema,
  type ActionProposal,
  type CaseSnapshot,
  type InboundMessage,
  type OutboundMessage,
  type Operation,
  type ResourceType,
  type ServiceCase,
  type Verification,
} from '@teekirol/shared-types';
import { z } from 'zod';

/**
 * What the customer chat screen needs to render one case.
 *
 * This is a presentation document derived from the shared `case-snapshot` aggregate; it
 * is not a wire contract of its own. Every field comes from a shared-types record or
 * from an availability read the workflow supplied, so the screen cannot show a detail or
 * an outcome that the case does not hold.
 */

export const chatDetailSchema = z.object({ label: shortTextSchema, value: shortTextSchema }).strict();
export type ChatDetail = z.infer<typeof chatDetailSchema>;

export const chatFeeSchema = moneySchema.extend({ text: shortTextSchema }).strict();
export type ChatFee = z.infer<typeof chatFeeSchema>;

export const chatOptionSchema = z
  .object({
    optionId: shortTextSchema,
    label: shortTextSchema,
    fee: chatFeeSchema.optional(),
    slot: z.object({ date: shortTextSchema, startTime: shortTextSchema }).strict().optional(),
  })
  .strict();
export type ChatOption = z.infer<typeof chatOptionSchema>;

export const chatActionStateSchema = z.enum([
  'none',
  'offered',
  'awaiting_confirmation',
  'pending',
  'confirmed',
  'failed',
  'needs_review',
  'awaiting_approval',
  'handed_off',
]);
export type ChatActionState = z.infer<typeof chatActionStateSchema>;

export const chatOperationSummarySchema = z
  .object({
    operationId: uuidSchema,
    status: operationStatusSchema,
    statusDetail: operationStatusDetailSchema,
    externalReference: z.string().min(1).max(200).optional(),
    requiresReconciliation: z.boolean(),
  })
  .strict();
export type ChatOperationSummary = z.infer<typeof chatOperationSummarySchema>;

export const chatVerificationSummarySchema = z
  .object({
    verificationId: uuidSchema,
    status: verificationStatusSchema,
    actions: z.array(actionKindSchema).min(1).max(10),
    resourceSuffix: shortTextSchema,
    expiresAt: timestampSchema,
    attemptsUsed: z.number().int().nonnegative(),
    attemptsLimit: z.number().int().min(1),
    verified: z.boolean(),
  })
  .strict();
export type ChatVerificationSummary = z.infer<typeof chatVerificationSummarySchema>;

export const chatMessageSchema = z
  .object({
    messageId: uuidSchema,
    role: z.enum(['customer', 'concierge']),
    channel: channelSchema,
    text: bodyTextSchema,
    at: timestampSchema,
    resolution: z.object({ kind: z.enum(['confirmed', 'pending', 'answered', 'next_step']), label: shortTextSchema }).strict().nullable(),
  })
  .strict();
export type ChatMessageView = z.infer<typeof chatMessageSchema>;

export const chatResumeSchema = z
  .object({
    fromStep: z.enum([
      'identity_verified',
      'options_presented',
      'parameters_confirmed',
      'dispatched',
      'outcome_confirmed',
      'handoff',
    ]),
    recordedAt: timestampSchema,
    summary: explanationSchema,
    resumable: z.boolean(),
  })
  .strict();
export type ChatResume = z.infer<typeof chatResumeSchema>;

export const customerChatViewSchema = z
  .object({
    contractVersion: z.literal('1.0'),
    caseId: uuidSchema,
    companyId: uuidSchema,
    status: caseStatusSchema,
    workflow: workflowSchema,
    requestSummary: explanationSchema,
    primaryChannel: channelSchema,
    updatedAt: timestampSchema,
    verification: chatVerificationSummarySchema.nullable(),
    verificationRequired: z.boolean(),
    verificationScope: z
      .object({
        resourceType: z.enum(['company', 'account', 'booking', 'payment', 'card', 'case']),
        resourceSuffix: shortTextSchema,
        actions: z.array(actionKindSchema).min(1).max(10),
      })
      .strict()
      .nullable(),
    action: z
      .object({
        state: chatActionStateSchema,
        /** The proposal and digest a confirmation must repeat, exactly as shown. */
        proposalId: uuidSchema.nullable(),
        parametersDigest: digestSchema.nullable(),
        note: explanationSchema,
        details: z.array(chatDetailSchema).max(20),
        fee: chatFeeSchema.nullable(),
        effects: z.array(explanationSchema).max(10),
        options: z.array(chatOptionSchema).max(10),
        operation: chatOperationSummarySchema.nullable(),
        canConfirm: z.boolean(),
        blockedReason: z.object({ code: shortTextSchema, detail: explanationSchema }).strict().nullable(),
      })
      .strict(),
    resume: chatResumeSchema,
  })
  .strict();

export type CustomerChatView = z.infer<typeof customerChatViewSchema>;

export interface CustomerChatViewOptions {
  /** Server time, used to decide whether the scoped verification is still valid. */
  readonly now: string;
  /** Live availability from the workflow read; never invented here. */
  readonly options?: readonly ChatOption[];
  /** Company-local timezone name shown beside slot times, for example Australia/Sydney. */
  readonly timeZone?: string;
  readonly locale?: string;
}

const RESOURCE_ID_KEYS: Readonly<Record<ResourceType, readonly string[]>> = {
  booking: ['bookingId', 'resourceId'],
  payment: ['paymentId', 'transactionId', 'resourceId'],
  card: ['cardId', 'resourceId'],
  account: ['accountId', 'resourceId'],
  company: ['companyId', 'resourceId'],
  case: ['caseId', 'resourceId'],
};

function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readSlot(value: unknown): { date: string; startTime: string } | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const date = readString(value as Record<string, unknown>, 'date');
  const startTime = readString(value as Record<string, unknown>, 'startTime');
  if (!date || !startTime) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(startTime)) return undefined;
  return { date, startTime };
}

/** `…4051`-style suffix, so a screen can name a record without printing its key. */
export function maskResourceId(resourceId: string): string {
  const compact = resourceId.replace(/[^A-Za-z0-9]/g, '');
  return compact.length <= 4 ? compact : `…${compact.slice(-4)}`;
}

export function formatMoney(amountMinor: number, currency: string, locale = 'en-AU'): string {
  const formatted = new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    currencyDisplay: 'code',
  }).format(amountMinor / 100);
  // `Intl` may use a narrow no-break space between the code and the amount.
  return formatted.replace(/[\u00a0\u202f]/g, ' ');
}

/**
 * A slot is a company-local date and time, so it is formatted as written rather than
 * converted: `2026-03-06` and `10:00` mean Friday 6 March at 10:00 where the company
 * operates, and the label says so.
 */
export function formatSlot(slot: { date: string; startTime: string }, locale = 'en-AU', timeZone = 'Australia/Sydney'): string {
  const [year, month, day] = slot.date.split('-').map(Number);
  const weekday = new Intl.DateTimeFormat(locale, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, day)));
  return `${weekday} at ${slot.startTime} (${timeZone} time)`;
}

function readFee(parameters: Record<string, unknown>, locale: string): ChatFee | null {
  const amountMinor = parameters.feeMinor;
  const currency = readString(parameters, 'currency');
  if (typeof amountMinor !== 'number' || !Number.isInteger(amountMinor) || amountMinor < 0) return null;
  if (!currency || !/^[A-Z]{3}$/.test(currency)) return null;
  return { amountMinor, currency, text: formatMoney(amountMinor, currency, locale) };
}

/** The exact details a customer confirms, from the proposal's pinned parameter shape. */
function proposalDetails(
  proposal: ActionProposal | undefined,
  locale: string,
  timeZone: string,
): ChatDetail[] {
  if (!proposal) return [];
  const parameters = proposal.parameters as Record<string, unknown>;
  const details: ChatDetail[] = [];

  const fromSlot = readSlot(parameters.fromSlot);
  const toSlot = readSlot(parameters.toSlot);
  if (fromSlot) details.push({ label: 'Current slot', value: formatSlot(fromSlot, locale, timeZone) });
  if (toSlot) details.push({ label: 'New slot', value: formatSlot(toSlot, locale, timeZone) });

  const resourceType = WORKFLOW_RESOURCE_TYPE[proposal.workflow];
  for (const key of RESOURCE_ID_KEYS[resourceType]) {
    const value = readString(parameters, key);
    if (value) {
      details.push({ label: 'Record', value: maskResourceId(value) });
      break;
    }
  }
  return details;
}

/**
 * The effects the customer is told about before confirming.
 *
 * When a confirmation exists, its recorded `materialEffects` are shown, because that is
 * what the customer actually agreed to. Before then they are derived from the exact
 * parameters, so the fee and the released slot are never hidden.
 */
function confirmationEffects(
  proposal: ActionProposal | undefined,
  fee: ChatFee | null,
  locale: string,
  timeZone: string,
): string[] {
  const recorded = proposal?.confirmation?.materialEffects;
  if (recorded && recorded.length > 0) return [...recorded];

  const parameters = (proposal?.parameters ?? {}) as Record<string, unknown>;
  const effects: string[] = [];
  if (fee) {
    effects.push(
      fee.amountMinor === 0 ? 'No fee applies.' : `A change fee of ${fee.text} applies.`,
    );
  }
  const toSlot = readSlot(parameters.toSlot);
  if (toSlot) effects.push(`The booking moves to ${formatSlot(toSlot, locale, timeZone)}.`);
  const fromSlot = readSlot(parameters.fromSlot);
  if (fromSlot) effects.push(`The existing slot on ${formatSlot(fromSlot, locale, timeZone)} is released.`);
  return effects;
}

/**
 * The verification badge the screen shows: what it covers, how many attempts are left and
 * whether it is still valid at `now`.
 */
export function toVerificationSummary(
  verification: Verification,
  now: string,
): ChatVerificationSummary {
  return {
    verificationId: verification.verificationId,
    status: verification.status,
    actions: verification.scope.actions,
    resourceSuffix: maskResourceId(verification.scope.resourceId),
    expiresAt: verification.expiresAt,
    attemptsUsed: verification.attempts.used,
    attemptsLimit: verification.attempts.limit,
    verified: verification.status === 'succeeded' && Date.parse(now) <= Date.parse(verification.expiresAt),
  };
}

function verificationSummary(verification: Verification | undefined, now: string): ChatVerificationSummary | null {
  if (!verification) return null;
  return toVerificationSummary(verification, now);
}

function verificationIsValid(
  verification: Verification | undefined,
  proposal: ActionProposal | undefined,
  now: string,
): boolean {
  if (!verification || !proposal) return false;
  return (
    verification.status === 'succeeded' &&
    Date.parse(now) <= Date.parse(verification.expiresAt) &&
    verification.scope.actions.includes(proposal.action)
  );
}

function latestOperation(operations: readonly Operation[]): Operation | undefined {
  if (operations.length === 0) return undefined;
  return [...operations].sort((left, right) => Date.parse(left.requestedAt) - Date.parse(right.requestedAt)).at(-1);
}

function operationSummary(operation: Operation | undefined): ChatOperationSummary | null {
  if (!operation) return null;
  return {
    operationId: operation.operationId,
    status: operation.status,
    statusDetail: operation.statusDetail,
    externalReference: operation.externalReference,
    requiresReconciliation: operation.requiresReconciliation,
  };
}

const STATE_NOTES: Readonly<Record<ChatActionState, string>> = {
  none: 'Tell us what you need and we will check it for you.',
  offered: 'Choose one of the times below.',
  awaiting_confirmation: 'Check the details and confirm the change.',
  pending: 'Your confirmation is recorded. The booking system is processing the change.',
  confirmed: 'The booking system confirmed the change.',
  failed: 'The change was not made. Nothing was changed on your booking.',
  needs_review:
    'We could not confirm the result. An adviser will check the operation before anything else happens.',
  awaiting_approval: 'An adviser needs to approve this change before it is submitted.',
  handed_off: 'An adviser is handling this request, so nothing is changed automatically.',
};

function resolveActionState(snapshot: CaseSnapshot): ChatActionState {
  const { case: serviceCase, proposal, approval, handoff } = snapshot;
  const operation = latestOperation(snapshot.operations);

  if (handoff && (handoff.status === 'accepted' || handoff.status === 'in_progress')) return 'handed_off';
  // `awaiting_operator` is a case the concierge has passed to a person: from the customer's
  // side it is the same state as an accepted handoff, and no action is offered.
  if (serviceCase.status === 'handed_off' || serviceCase.status === 'awaiting_operator') return 'handed_off';
  if (serviceCase.owner.kind === 'operator' || serviceCase.owner.automationPaused) return 'handed_off';
  if (isWithdrawn(proposal)) return 'none';

  // An operation only describes the proposal it was dispatched for. When a later proposal
  // supersedes it — a rejected slot replaced by fresh options, or a second change on the same
  // case — the new proposal is what the customer is being asked about, so its state decides.
  const currentOperation =
    operation !== undefined && (proposal === undefined || operation.proposalId === proposal.proposalId)
      ? operation
      : undefined;
  if (currentOperation) {
    if (currentOperation.status === 'confirmed') return 'confirmed';
    if (currentOperation.status === 'unknown' || currentOperation.requiresReconciliation) {
      return 'needs_review';
    }
    if (currentOperation.status === 'rejected' || currentOperation.status === 'failed') return 'failed';
    if (currentOperation.statusDetail === 'awaiting_approval') return 'awaiting_approval';
    return 'pending';
  }
  if (approval && approval.status === 'pending') return 'awaiting_approval';
  if (proposal) {
    if (proposal.confirmation) return 'pending';
    return 'awaiting_confirmation';
  }
  return 'none';
}

function isWithdrawn(proposal: ActionProposal | undefined): boolean {
  return proposal?.status === 'rejected' || proposal?.status === 'superseded' || proposal?.status === 'expired';
}

function blockedReasonFor(input: {
  readonly serviceCase: ServiceCase;
  readonly proposal: ActionProposal | undefined;
  readonly snapshot: CaseSnapshot;
  readonly verificationValid: boolean;
}): { code: string; detail: string } | null {
  const { serviceCase, proposal, snapshot, verificationValid } = input;
  if (!proposal) return null;
  if (serviceCase.owner.kind === 'operator' || serviceCase.owner.automationPaused) {
    return { code: 'operator_owns_case', detail: 'An adviser is handling this request.' };
  }
  if (!verificationValid) {
    return {
      code: 'verification_required',
      detail: `Confirm it is you before this ${proposal.action === 'booking.update' ? 'change' : 'request'} can be submitted.`,
    };
  }
  const decision = snapshot.decision;
  if (!decision) {
    return { code: 'policy_pending', detail: 'This change is being checked before it is submitted.' };
  }
  if (decision.outcome === 'deny') return { code: 'policy_denied', detail: decision.reason.detail };
  if (decision.outcome === 'require_approval') {
    return { code: 'approval_required', detail: 'An adviser needs to approve this change before it is submitted.' };
  }
  if (decision.outcome === 'review') {
    return { code: 'review_required', detail: 'This change needs a check by an adviser before it is submitted.' };
  }
  return null;
}

/**
 * The transcript for one conversation.
 *
 * Every concierge reply carries the claim its operation record supports, so the screen can
 * show whether an answer was verified, submitted, still pending or merely a next step.
 */
export function toChatTranscript(
  messages: readonly (InboundMessage | OutboundMessage)[],
): ChatMessageView[] {
  return [...messages]
    .sort((left, right) => {
      const leftAt = 'delivery' in left ? left.delivery.receivedAt : left.createdAt;
      const rightAt = 'delivery' in right ? right.delivery.receivedAt : right.createdAt;
      return Date.parse(leftAt) - Date.parse(rightAt);
    })
    .map((message) => {
      if ('delivery' in message) {
        return {
          messageId: message.messageId,
          role: 'customer' as const,
          channel: message.delivery.channel,
          text: message.text,
          at: message.delivery.receivedAt,
          resolution: null,
        };
      }
      const claim = message.resolutionClaim;
      const resolution =
        claim.kind === 'action_confirmed'
          ? { kind: 'confirmed' as const, label: `Confirmed · ${claim.externalReference}` }
          : claim.kind === 'answer_from_record'
            ? { kind: 'answered' as const, label: 'Answered from a live record' }
            : claim.kind === 'pending_update'
              ? {
                  kind: 'pending' as const,
                  label:
                    claim.reason === 'awaiting_approval'
                      ? 'Submitted · waiting for approval'
                      : claim.reason === 'outcome_unknown'
                        ? 'Submitted · outcome being checked'
                        : 'Submitted · waiting on the booking system',
                }
              : claim.kind === 'next_step'
                ? { kind: 'next_step' as const, label: 'Next step' }
                : null;
      return {
        messageId: message.messageId,
        role: 'concierge' as const,
        channel: message.to.channel,
        text: message.content.text,
        at: message.createdAt,
        resolution,
      };
    });
}

const RESUME_SUMMARIES: Readonly<Record<ChatResume['fromStep'], string>> = {
  identity_verified: 'Continue where you left off. Your identity is verified for this request.',
  options_presented: 'Continue where you left off and choose a time.',
  parameters_confirmed: 'You confirmed the change. We are completing it.',
  dispatched: 'The change was submitted. We are checking the result.',
  outcome_confirmed: 'Your last change was confirmed by the booking system.',
  handoff: 'An adviser is looking after this request.',
};

const RESUMABLE_STATES: readonly ChatActionState[] = [
  'awaiting_confirmation',
  'pending',
  'needs_review',
  'awaiting_approval',
  'handed_off',
];

/**
 * Derive the customer chat view for one case.
 *
 * `options` are the live availability the workflow just read. They are passed in rather
 * than looked up so this function never states availability of its own.
 */
export function deriveCustomerChatView(
  snapshot: CaseSnapshot,
  options: CustomerChatViewOptions,
): CustomerChatView {
  const serviceCase = snapshot.case;
  const withdrawn = isWithdrawn(snapshot.proposal);
  const proposal = withdrawn ? undefined : snapshot.proposal;
  const locale = options.locale ?? 'en-AU';
  const timeZone = options.timeZone ?? 'Australia/Sydney';
  const state = resolveActionState(snapshot);
  const verification = verificationSummary(snapshot.verification, options.now);
  const verificationValid = verificationIsValid(snapshot.verification, proposal, options.now);
  const fee = readFee((proposal?.parameters ?? {}) as Record<string, unknown>, locale);
  const operation = withdrawn ? undefined : latestOperation(snapshot.operations);
  const resourceType = proposal ? WORKFLOW_RESOURCE_TYPE[proposal.workflow] : 'case';
  const resourceSuffix = verification
    ? verification.resourceSuffix
    : (() => {
        const parameters = (proposal?.parameters ?? {}) as Record<string, unknown>;
        for (const key of RESOURCE_ID_KEYS[resourceType]) {
          const value = readString(parameters, key);
          if (value) return maskResourceId(value);
        }
        return maskResourceId(serviceCase.caseId);
      })();

  const canConfirm =
    state === 'awaiting_confirmation' &&
    proposal !== undefined &&
    proposal.confirmation === undefined &&
    verificationValid &&
    blockedReasonFor({ serviceCase, proposal, snapshot, verificationValid }) === null;

  const step = serviceCase.lastConfirmedStep;

  return customerChatViewSchema.parse({
    contractVersion: '1.0',
    caseId: serviceCase.caseId,
    companyId: serviceCase.companyId,
    status: serviceCase.status,
    workflow: serviceCase.workflow,
    requestSummary: serviceCase.request.summary,
    primaryChannel: serviceCase.primaryChannel,
    updatedAt: serviceCase.updatedAt,
    verification,
    verificationRequired: state === 'awaiting_confirmation' && !verificationValid,
    verificationScope: proposal
      ? { resourceType, resourceSuffix, actions: [proposal.action] }
      : null,
    action: {
      state,
      proposalId: proposal?.proposalId ?? null,
      parametersDigest: proposal?.parametersDigest ?? null,
      note: STATE_NOTES[state],
      details: proposalDetails(proposal, locale, timeZone),
      fee,
      effects: confirmationEffects(proposal, fee, locale, timeZone),
      options: state === 'awaiting_confirmation' || state === 'offered' || state === 'failed'
        ? (options.options ?? []).slice(0, 10)
        : [],
      operation: operationSummary(operation),
      canConfirm,
      blockedReason: state === 'awaiting_confirmation'
        ? blockedReasonFor({ serviceCase, proposal, snapshot, verificationValid })
        : null,
    },
    resume: {
      fromStep: step.step,
      recordedAt: step.recordedAt,
      summary: RESUME_SUMMARIES[step.step],
      resumable: RESUMABLE_STATES.includes(state),
    },
  });
}
