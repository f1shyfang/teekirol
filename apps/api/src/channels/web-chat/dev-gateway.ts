import {
  buildConciergeReply,
  ChatIntakeNotAdmittedError,
  ChatIntakeUnavailableError,
  deterministicUuid,
  maskResourceId,
  resolutionClaimForOperation,
  webChatMessageId,
  type ChatIntakeAcceptInput,
  type ChatSession,
  type ChatSessionStore,
} from '@teekirol/integrations';
import {
  caseSnapshotSchema,
  createActionProposal,
  parametersDigest,
  type ActionProposal,
  type ActionKind,
  type CaseSnapshot,
  type CaseStatus,
  type InboundMessage,
  type Operation,
  type OutboundMessage,
  type PolicyDecision,
  type ServiceCase,
  type Verification,
} from '@teekirol/shared-types';

import type { CheckedInboundResolver, CaseAttachmentLinker } from '../../guardrails/content-gate.js';
import type { StandaloneReplyPublication } from '../../guardrails/transcript-writer.js';
import type {
  ChatCaseGateway,
  ChatClock,
  ChatConfirmationResult,
  ChatConversationState,
  ChatVerificationResult,
} from './ports.js';

/**
 * A scripted case gateway for development and tests.
 *
 * It stands in for C, D, E and F so the channel, the API endpoints and the customer route
 * can be exercised end to end before those land. It builds real contract documents from the
 * shared schemas and follows the booking example in issue #1, but it is not a sandbox: the
 * reference it returns is synthetic and J must replace it with the real gateway.
 *
 * It is not exempt from the platform controls. Every accepted message is the content the
 * content gate admitted for this conversation and delivery — never the text a caller passed —
 * and each message is linked to the case it opened through the same append-only ledger the
 * pilot uses.
 *
 * The two openings, the AUD 15.00 fee and the booking parameter shape come from
 * `fixtures/v1/valid/action-proposal.confirmed-booking.json`.
 */

export type DevScenario = 'confirmed' | 'pending' | 'slot_lost' | 'unknown_outcome';

export const DEV_COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
export const DEV_BOOKING_ID = '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4051';
const DEV_SERVICE_ID = '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d';
const DEV_FEE_MINOR = 1500;
const DEV_CURRENCY = 'AUD';
const DEV_VERIFICATION_MINUTES = 15;
const DEV_ATTEMPT_LIMIT = 3;
/**
 * What a customer is told about a change whose readback was not published.
 *
 * The planned sentence is not shown in its place: the publication either admitted a projection
 * or withheld the reply, and the operation's own status is what carries the outcome.
 */
const WITHHELD_READBACK =
  'The change was submitted. This conversation will show the confirmed details when they can be shared.';

export { WITHHELD_READBACK };
const POLICY = { policyId: 'booking-changes', version: '3.2.0', effectiveFrom: '2026-01-01T00:00:00.000Z' } as const;

export interface DevelopmentGatewayOptions {
  /**
   * Explicit opt-in to synthetic state, and the only value that composes this gateway.
   *
   * The gateway holds a scripted booking and verification flow in memory, so it is never a
   * default: a caller has to name the fixture composition, and the module refuses to build it
   * where the gateway is missing.
   */
  readonly developmentFixture: boolean;
  readonly clock: ChatClock;
  readonly companyId?: string;
  readonly scenario?: DevScenario;
  /** The one-time code the development verification flow accepts. */
  readonly verificationCode?: string;
  /** The session store the submission's conversation is resolved from. */
  readonly sessions: ChatSessionStore;
  /** The admitted content and case-linkage writer. Required: nothing is accepted without it. */
  readonly guard: CheckedInboundResolver & CaseAttachmentLinker;
  /**
   * The publication decision for a reply before it joins the simulated transcript. Required:
   * a conversation row the customer can read is a publication, so it is never stored undecided.
   */
  readonly publication: StandaloneReplyPublication;
}

interface Slots {
  readonly from: { readonly date: string; readonly startTime: string };
  readonly to: { readonly date: string; readonly startTime: string };
  readonly alternative: { readonly date: string; readonly startTime: string };
}

interface DevConversation {
  readonly caseId: string;
  readonly proposalId: string;
  readonly operationId: string;
  readonly actorId: string;
  readonly participantId: string;
  readonly address: string;
  readonly companyId: string;
  readonly createdAt: string;
  readonly slots: Slots;
  updatedAt: string;
  status: CaseStatus;
  verification: Verification;
  proposal: ActionProposal | null;
  decision: PolicyDecision | null;
  operations: Operation[];
  messages: (InboundMessage | OutboundMessage)[];
  lastStep: ServiceCase['lastConfirmedStep'];
  greeted: boolean;
  hasVerified: boolean;
}

function addDays(now: string, days: number): string {
  const date = new Date(now);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function addMinutes(now: string, minutes: number): string {
  return new Date(Date.parse(now) + minutes * 60_000).toISOString();
}

/** How many characters may pass before a hex letter, so a digit run cannot reach eight. */
const OPERATION_ID_RUN_LIMIT = 3;
/** RFC 4122 fixes the version and the variant nibble; neither may be turned into a letter. */
const VERSION_NIBBLE_INDEX = 14;
const VARIANT_NIBBLE_INDEX = 19;
const HEX_LETTERS = 'abcdef';

/**
 * The synthetic operation identifier, laid out so the content guard always admits it.
 *
 * The guard decides a readback's claim field by field and withholds the reply when the exact
 * operation id it was handed is not the value it decided, which is what happens when
 * `scanContent` reads that id as personal data. It reads a run of eight or more digits between
 * hyphens as a phone number, and this id is hex derived from the conversation's suffix, so a
 * derivation straight from that suffix contained such a run for some addresses and the fixture
 * could then never show the confirmed path it exists for.
 *
 * So the derivation stays `deterministicUuid` and only the layout changes: a hex letter takes
 * the place of any character that would be the fourth to continue a digit run, hyphens included
 * because the detector reads them as continuation. The version and variant nibbles stay where
 * RFC 4122 puts them, and the letters come from a second derivation of the same suffix, so the
 * identifier is stable, as unique as before, and admissible.
 */
function guardSafeOperationId(suffix: string): string {
  const derived = deterministicUuid(`operation:${suffix}`);
  const separators = [...deterministicUuid(`operation-separator:${suffix}`).replaceAll('-', '')].map(
    (char) => HEX_LETTERS[Number.parseInt(char, 16) % HEX_LETTERS.length],
  );
  let separator = 0;
  /** Characters since the last hex letter: a hyphen continues the run the detector scans. */
  let run = 0;
  let id = '';
  for (let index = 0; index < derived.length; index += 1) {
    const char = derived[index];
    const fixed = index === VERSION_NIBBLE_INDEX || index === VARIANT_NIBBLE_INDEX;
    const digit = char >= '0' && char <= '9';
    if (fixed || !digit || run < OPERATION_ID_RUN_LIMIT) {
      id += char;
      run = char >= 'a' && char <= 'f' ? 0 : run + 1;
      continue;
    }
    id += separators[separator % separators.length];
    separator += 1;
    run = 0;
  }
  return id;
}

export class DevelopmentChatGateway implements ChatCaseGateway {
  private readonly conversations = new Map<string, DevConversation>();
  private readonly clock: ChatClock;
  private readonly companyId: string;
  private readonly scenario: DevScenario;
  private readonly verificationCode: string;
  private readonly sessions: ChatSessionStore;
  private readonly guard: CheckedInboundResolver & CaseAttachmentLinker;
  private readonly publication: StandaloneReplyPublication;

  constructor(options: DevelopmentGatewayOptions) {
    // Synthetic state is only reachable through an explicit fixture composition. The check is
    // repeated here, not only at the module boundary, so a directly constructed gateway cannot
    // stand in for a durable one by omission.
    if (options.developmentFixture !== true) {
      throw new Error(
        'web chat: the scripted development gateway requires developmentFixture: true',
      );
    }
    // The production refusal the module boundary enforces is repeated here, so a directly
    // constructed gateway cannot put the synthetic proof simulator into a production process by
    // bypassing the composition that would have refused it.
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'web chat: the scripted development gateway cannot be composed in production; supply a case gateway',
      );
    }
    this.clock = options.clock;
    this.companyId = options.companyId ?? DEV_COMPANY_ID;
    this.scenario = options.scenario ?? 'confirmed';
    this.verificationCode = options.verificationCode ?? '123456';
    this.sessions = options.sessions;
    this.guard = options.guard;
    this.publication = options.publication;
  }

  async load(input: { session: ChatSession; now: string }): Promise<ChatConversationState> {
    // The conversation is resolved from the session the store holds for this identifier, never
    // from the address the caller passed: a hand-built session cannot name another
    // conversation's case, and a session of another tenant or an unauthenticated one sees none.
    const stored = await this.storedSession(input.session);
    if (stored === null) return { kind: 'no_case' };
    const conversation = this.conversations.get(stored.address);
    if (!conversation) return { kind: 'no_case' };
    if (stored.caseId !== undefined && stored.caseId !== conversation.caseId) {
      return { kind: 'no_case' };
    }

    if (!this.verificationValid(conversation, input.now)) {
      const canRequestNewCode = this.canRenewVerification(conversation, input.now);
      return {
        kind: 'locked',
        caseId: conversation.caseId,
        workflow: 'update_booking',
        scope: {
          resourceType: 'booking',
          resourceSuffix: maskResourceId(DEV_BOOKING_ID),
          actions: ['booking.update'],
        },
        ...(canRequestNewCode ? { canRequestNewCode } : {}),
        detail: canRequestNewCode
          ? 'Your verification expired. Request a new code to see your conversation.'
          : 'This request is already in progress. Confirm it is you to continue.',
      };
    }
    return { kind: 'visible', snapshot: this.snapshot(conversation), options: this.options(conversation) };
  }

  /**
   * Accept one submission whose content the platform already admitted.
   *
   * The conversation is resolved from the session store, the admitted content is read back
   * from the checkpoint written for that conversation and delivery, and the caller's own copy
   * of the text is ignored. A message the gate did not admit, a session of another tenant or
   * conversation, and content recorded for a different message are all refused without
   * touching the conversation.
   */
  async accept(input: ChatIntakeAcceptInput): Promise<{ reply?: OutboundMessage }> {
    const { message } = input;
    const session = await this.sessions.find(input.sessionId);
    if (
      session === null ||
      session.companyId !== this.companyId ||
      session.companyId !== message.companyId ||
      session.address !== message.from.address
    ) {
      throw new ChatIntakeNotAdmittedError();
    }
    const admitted = await this.guard.resumeInbound({
      companyId: session.companyId,
      sessionId: session.sessionId,
      clientMessageId: message.delivery.deliveryId,
    });
    if (admitted.kind === 'unavailable') throw new ChatIntakeUnavailableError();
    if (admitted.kind === 'not_committed') throw new ChatIntakeNotAdmittedError();
    // The contract message id is derived from the conversation and delivery. A record written
    // for another delivery cannot be spent here, and a historical checkpoint that carries no
    // message id is compared through the same derived id rather than accepted on the caller's
    // word.
    const messageId = webChatMessageId({
      companyId: session.companyId,
      address: session.address,
      clientMessageId: message.delivery.deliveryId,
    });
    if (message.messageId !== messageId) throw new ChatIntakeNotAdmittedError();
    if (admitted.messageId !== undefined && admitted.messageId !== messageId) {
      throw new ChatIntakeNotAdmittedError();
    }

    // Every stored field comes from the trusted conversation and the recorded checkpoint; the
    // caller's case, sender, delivery and text are not carried over.
    const checked: InboundMessage = {
      contractVersion: '1.0',
      messageId,
      companyId: session.companyId,
      delivery: {
        channel: 'web_chat',
        deliveryId: message.delivery.deliveryId,
        receivedAt: message.delivery.receivedAt,
        provider: 'web-chat',
        authenticated: true,
        attempts: 1,
      },
      from: { channel: 'web_chat', address: session.address },
      ...(session.caseId === undefined ? {} : { caseId: session.caseId }),
      contentType: 'text',
      text: admitted.text,
      consent: { status: 'not_requested' },
    };
    const conversation = this.conversationFor(checked.from.address, checked.delivery.receivedAt);
    // The message is linked to the case it joined before the case can be read, and the link is
    // the intake decision's successor: a refusal or a ledger fault stops the accept instead of
    // storing an unlinked message.
    const linked = await this.guard.linkCase({
      companyId: session.companyId,
      caseId: conversation.caseId,
      messageId: checked.messageId,
      intakeDecisionId: admitted.decisionId,
      at: checked.delivery.receivedAt,
      // The delivery the session and client message name, so a checkpoint written before message
      // ids were recorded attaches through the same scoped reference the admission wrote.
      delivery: {
        sessionId: session.sessionId,
        address: session.address,
        clientMessageId: message.delivery.deliveryId,
      },
    });
    if (linked.kind === 'refused') throw new ChatIntakeNotAdmittedError();
    if (linked.kind === 'unavailable') throw new ChatIntakeUnavailableError();

    conversation.messages.push(checked);
    conversation.updatedAt = checked.delivery.receivedAt;

    if (conversation.greeted) {
      // Later messages would go to the AI service; this stub replies once per conversation.
      return {};
    }
    conversation.greeted = true;
    this.plan(conversation, checked.delivery.receivedAt);

    const reply = buildConciergeReply({
      companyId: conversation.companyId,
      caseId: conversation.caseId,
      to: { channel: 'web_chat', address: conversation.address },
      kind: 'text',
      text: `I found two openings on ${conversation.slots.to.date}: ${conversation.slots.to.startTime} and ${conversation.slots.alternative.startTime}. A change fee of ${DEV_CURRENCY} 15.00 applies. Confirm the time you want and I will move the booking.`,
      claim: {
        kind: 'answer_from_record',
        sourceRecord: 'booking-sandbox.availability',
        readAt: checked.delivery.receivedAt,
      },
      createdAt: checked.delivery.receivedAt,
      inReplyToMessageId: checked.messageId,
    });
    // The simulated transcript is what the customer reads, so the reply is published under the
    // same guard as a durable one: its body and every subsidiary field are decided first, and a
    // reply nobody admitted is not stored at all.
    const published = await this.publication.publish(reply);
    if (published === null) return {};
    conversation.messages.push(published);
    return { reply: published };
  }

  async verify(input: Parameters<ChatCaseGateway['verify']>[0]): Promise<ChatVerificationResult> {
    // The conversation is resolved from the stored session and its case link, never from the
    // address the caller passed: another conversation's case cannot be verified from here.
    const conversation = await this.ownedConversation({
      session: input.session,
      caseId: input.caseId,
    });
    if (!conversation || input.action !== 'booking.update' ||
      (input.resourceId !== undefined && input.resourceId !== DEV_BOOKING_ID)) {
      return {
        outcome: 'not_available',
        detail: 'That request is not available in this conversation.',
        verification: null,
        attemptsUsed: 0,
        attemptsLimit: DEV_ATTEMPT_LIMIT,
        expiresAt: null,
      };
    }

    const verification = conversation.verification;
    if ('requestNewCode' in input) {
      if (!this.canRenewVerification(conversation, input.now)) {
        return this.verificationResult(conversation, 'not_available', 'A new code is not available for this request.');
      }
      conversation.verification = {
        ...verification,
        verificationId: deterministicUuid(`renew:${verification.verificationId}`),
        status: 'pending',
        attempts: { used: 0, limit: DEV_ATTEMPT_LIMIT },
        startedAt: input.now,
        expiresAt: addMinutes(input.now, DEV_VERIFICATION_MINUTES),
        completedAt: undefined,
      };
      return this.verificationResult(conversation, 'expired', 'I sent a new code. Enter it to continue.');
    }
    if (verification.status === 'locked') {
      return this.verificationResult(conversation, 'locked', 'Too many attempts. An adviser can verify you another way.');
    }
    if (Date.parse(input.now) >= Date.parse(verification.expiresAt)) {
      if (verification.status === 'pending') {
        conversation.verification = { ...verification, status: 'expired', failureReason: 'expired' };
      }
      return this.verificationResult(conversation, 'expired', 'That verification window has closed. Start again.');
    }
    if (verification.status === 'succeeded') {
      return this.verificationResult(conversation, 'not_available', 'You already verified for this request.');
    }

    const used = verification.attempts.used + 1;
    if (input.code.trim() === this.verificationCode) {
      conversation.verification = {
        ...verification,
        status: 'succeeded',
        attempts: { used, limit: verification.attempts.limit },
        completedAt: input.now,
        failureReason: undefined,
      };
      conversation.hasVerified = true;
      if (conversation.lastStep.step === 'request_opened') {
        conversation.lastStep = {
          stepId: `identity-verified:${verification.verificationId}`,
          step: 'identity_verified',
          recordedAt: input.now,
        };
      }
      conversation.updatedAt = input.now;
      return this.verificationResult(conversation, 'verified', 'Verified for this booking.');
    }

    const exhausted = used >= verification.attempts.limit;
    conversation.verification = {
      ...verification,
      status: exhausted ? 'locked' : 'pending',
      attempts: { used, limit: verification.attempts.limit },
      failureReason: 'incorrect_response',
    };
    return this.verificationResult(
      conversation,
      exhausted ? 'locked' : 'failed',
      exhausted
        ? 'Too many attempts. An adviser can verify you another way.'
        : `That code did not match. ${verification.attempts.limit - used} attempts left.`,
    );
  }

  async confirm(input: {
    session: ChatSession;
    caseId: string;
    proposalId: string;
    parametersDigest: string;
    now: string;
  }): Promise<ChatConfirmationResult> {
    // As in `verify`, the confirmation is a decision over the caller's stored conversation.
    const conversation = await this.ownedConversation({
      session: input.session,
      caseId: input.caseId,
    });
    if (!conversation || !conversation.proposal) {
      return this.blocked('request_unavailable', 'That request is not available in this conversation.');
    }
    if (conversation.proposal.proposalId !== input.proposalId) {
      return this.blocked('request_unavailable', 'That request was replaced. Reload to see the current details.');
    }
    if (!this.verificationValid(conversation, input.now)) {
      return this.blocked('verification_required', 'Confirm it is you before this change is submitted.');
    }
    if (parametersDigest(conversation.proposal.parameters) !== input.parametersDigest) {
      return {
        outcome: 'parameters_changed',
        detail: 'The details changed since you looked. Check the new details and confirm again.',
        operation: null,
        blockedReason: { code: 'parameters_changed', detail: 'The confirmed parameters are out of date.' },
      };
    }

    if (this.scenario === 'slot_lost') {
      const rejected = this.operation(conversation, 'rejected', 'validation_failed', input.now);
      conversation.operations.push(rejected);
      conversation.status = 'awaiting_customer';
      conversation.lastStep = {
        stepId: 'booking-change-outcome',
        step: 'dispatched',
        recordedAt: input.now,
        operationId: rejected.operationId,
      };
      const reply = this.reply(
        conversation,
        rejected,
        `That time is no longer available. ${conversation.slots.to.startTime} on ${conversation.slots.to.date} was taken, and nothing was charged. There is still ${conversation.slots.alternative.startTime} on the same day.`,
        input.now,
      );
      const published = await this.publication.publish(reply);
      if (published !== null) conversation.messages.push(published);
      return {
        outcome: 'blocked',
        detail: 'That time is no longer available. Choose another time.',
        operation: this.operationSummary(rejected),
        blockedReason: { code: 'slot_unavailable', detail: 'The requested slot was taken before the change was made.' },
      };
    }

    const confirmation = {
      contractVersion: '1.0' as const,
      confirmationId: deterministicUuid(`confirmation:${conversation.caseId}`),
      proposalId: conversation.proposal.proposalId,
      parametersDigest: conversation.proposal.parametersDigest,
      confirmedBy: { actorId: conversation.actorId, kind: 'customer' as const },
      confirmedAt: input.now,
      channel: 'web_chat' as const,
      materialEffects: [
        `A change fee of ${DEV_CURRENCY} 15.00 applies.`,
        `The existing slot on ${conversation.slots.from.date} at ${conversation.slots.from.startTime} is released.`,
      ],
    };
    conversation.proposal = { ...conversation.proposal, status: 'confirmed', confirmation };

    const status = this.scenario === 'confirmed' ? 'confirmed' : this.scenario === 'pending' ? 'in_flight' : 'unknown';
    const statusDetail = status === 'confirmed' ? 'reconciled' : status === 'in_flight' ? 'dispatched' : 'timeout_after_write';
    const operation = this.operation(
      conversation,
      status,
      statusDetail,
      input.now,
      status === 'confirmed' ? `BK-${conversation.caseId.slice(-5).toUpperCase()}` : undefined,
      status === 'unknown',
    );
    conversation.operations.push(operation);
    conversation.status = status === 'confirmed' ? 'resolved' : 'awaiting_backend';
    conversation.lastStep = {
      stepId: 'booking-change-outcome',
      step: status === 'confirmed' ? 'outcome_confirmed' : 'dispatched',
      recordedAt: input.now,
      operationId: operation.operationId,
    };
    conversation.updatedAt = input.now;

    const text =
      status === 'confirmed'
        ? `Your booking is moved to ${conversation.slots.to.date} at ${conversation.slots.to.startTime}. Reference ${operation.externalReference}. The change fee is ${DEV_CURRENCY} 15.00.`
        : status === 'in_flight'
          ? `We submitted the change to ${conversation.slots.to.date} at ${conversation.slots.to.startTime}. The booking system has not confirmed it yet, so nothing here is final until it does.`
          : `We submitted the change and could not confirm the result. An adviser will check it before anything else happens.`;
    const readback = await this.publication.publish(
      this.reply(conversation, operation, text, input.now),
    );
    // A refused or undecided readback is withheld: the operation and its real status stand, so
    // a completed booking is never lost to a reply the platform would not publish.
    if (readback !== null) conversation.messages.push(readback);

    return {
      outcome: status === 'confirmed' ? 'confirmed' : 'pending',
      // The customer is shown the admitted projection, never the planned sentence beside it: a
      // readback the platform redacted reads as its projection, and one it withheld reads as the
      // fixed status. The operation, its status and its reconciliation flag are unaffected.
      detail: readback?.content.text ?? WITHHELD_READBACK,
      operation: this.operationSummary(operation),
      blockedReason: null,
    };
  }

  /**
   * The stored session this identifier resolves to, when it is the one the caller presented.
   *
   * A session is a server record, so a read resolves it again rather than trusting the copy it
   * was handed: the identifier, the tenant, the address and the authentication instant all have
   * to be the stored ones before anything of this conversation is read.
   */
  private async storedSession(presented: ChatSession): Promise<ChatSession | null> {
    const stored = await this.sessions.find(presented.sessionId);
    if (stored === null) return null;
    if (stored.sessionId !== presented.sessionId) return null;
    if (stored.companyId !== this.companyId || stored.companyId !== presented.companyId) return null;
    if (stored.address !== presented.address) return null;
    return stored;
  }

  /**
   * The conversation a stored session actually owns for the case it names.
   *
   * A verification or confirmation changes synthetic state, so it is resolved the way a read is:
   * the session id, tenant and address come from the store, and the case has to be the one that
   * session is linked to. A hand-built session therefore cannot decide another conversation.
   */
  private async ownedConversation(input: {
    readonly session: ChatSession;
    readonly caseId: string;
  }): Promise<DevConversation | null> {
    const stored = await this.storedSession(input.session);
    if (stored === null) return null;
    const conversation = this.conversations.get(stored.address);
    if (!conversation) return null;
    if (stored.caseId !== undefined && stored.caseId !== conversation.caseId) return null;
    if (input.caseId !== conversation.caseId) return null;
    return conversation;
  }

  private conversationFor(address: string, now: string): DevConversation {
    const existing = this.conversations.get(address);
    if (existing) return existing;

    const suffix = address.replace(/[^a-z0-9]/gi, '').slice(-8);
    const conversation: DevConversation = {
      caseId: deterministicUuid(`case:${suffix}`),
      proposalId: deterministicUuid(`proposal:${suffix}`),
      operationId: guardSafeOperationId(suffix),
      actorId: deterministicUuid(`actor:${suffix}`),
      participantId: deterministicUuid(`participant:${suffix}`),
      address,
      companyId: this.companyId,
      createdAt: now,
      updatedAt: now,
      slots: {
        from: { date: addDays(now, 1), startTime: '09:00' },
        to: { date: addDays(now, 2), startTime: '10:00' },
        alternative: { date: addDays(now, 2), startTime: '14:00' },
      },
      status: 'awaiting_customer',
      verification: {
        contractVersion: '1.0',
        verificationId: deterministicUuid(`verification:${suffix}`),
        companyId: this.companyId,
        subjectActorId: deterministicUuid(`actor:${suffix}`),
        workflow: 'update_booking',
        scope: { resourceType: 'booking', resourceId: DEV_BOOKING_ID, actions: ['booking.update'] },
        level: 'challenge',
        status: 'pending',
        attempts: { used: 0, limit: DEV_ATTEMPT_LIMIT },
        startedAt: now,
        expiresAt: addMinutes(now, DEV_VERIFICATION_MINUTES),
        secretsRecorded: false,
      },
      proposal: null,
      decision: null,
      operations: [],
      messages: [],
      lastStep: { stepId: 'case-opened', step: 'request_opened', recordedAt: now },
      greeted: false,
      hasVerified: false,
    };
    this.conversations.set(address, conversation);
    return conversation;
  }

  private plan(conversation: DevConversation, now: string): void {
    const parameters = {
      bookingId: DEV_BOOKING_ID,
      serviceId: DEV_SERVICE_ID,
      fromSlot: conversation.slots.from,
      toSlot: conversation.slots.to,
      feeMinor: DEV_FEE_MINOR,
      currency: DEV_CURRENCY,
    };
    conversation.proposal = createActionProposal({
      proposalId: conversation.proposalId,
      caseId: conversation.caseId,
      companyId: conversation.companyId,
      workflow: 'update_booking',
      action: 'booking.update',
      proposedBy: { kind: 'ai' },
      proposedAt: now,
      parameters,
      status: 'awaiting_confirmation',
    });
    conversation.decision = {
      contractVersion: '1.0',
      decisionId: deterministicUuid(`decision:${conversation.caseId}`),
      companyId: conversation.companyId,
      caseId: conversation.caseId,
      proposalId: conversation.proposalId,
      action: 'booking.update',
      evaluatedAt: now,
      policy: { ...POLICY },
      outcome: 'allow',
      reason: {
        code: 'policy_allowed',
        detail: 'One move per booking with a 15.00 AUD fee is allowed up to 24 hours before the slot.',
      },
      parametersDigest: conversation.proposal.parametersDigest,
    };
    conversation.status = 'awaiting_customer';
  }

  private verificationValid(conversation: DevConversation, now: string): boolean {
    return (
      conversation.verification.status === 'succeeded' &&
      Date.parse(now) < Date.parse(conversation.verification.expiresAt)
    );
  }

  private canRenewVerification(conversation: DevConversation, now: string): boolean {
    const { status, attempts, expiresAt } = conversation.verification;
    return Date.parse(now) >= Date.parse(expiresAt) && (
      status === 'succeeded' ||
      (conversation.hasVerified && (status === 'pending' || status === 'expired') && attempts.used === 0)
    );
  }

  private verificationResult(
    conversation: DevConversation,
    outcome: ChatVerificationResult['outcome'],
    detail: string,
  ): ChatVerificationResult {
    return {
      outcome,
      detail,
      verification: conversation.verification,
      attemptsUsed: conversation.verification.attempts.used,
      attemptsLimit: conversation.verification.attempts.limit,
      expiresAt: conversation.verification.expiresAt,
    };
  }

  private blocked(code: string, detail: string): ChatConfirmationResult {
    return { outcome: 'blocked', detail, operation: null, blockedReason: { code, detail } };
  }

  private options(conversation: DevConversation) {
    const fee = { amountMinor: DEV_FEE_MINOR, currency: DEV_CURRENCY, text: `${DEV_CURRENCY} 15.00` };
    return [
      { optionId: 'slot-1', label: `${conversation.slots.to.date} at ${conversation.slots.to.startTime}`, slot: conversation.slots.to, fee },
      {
        optionId: 'slot-2',
        label: `${conversation.slots.alternative.date} at ${conversation.slots.alternative.startTime}`,
        slot: conversation.slots.alternative,
        fee,
      },
    ];
  }

  private operation(
    conversation: DevConversation,
    status: Operation['status'],
    statusDetail: Operation['statusDetail'],
    now: string,
    externalReference?: string,
    requiresReconciliation = false,
  ): Operation {
    const proposal = conversation.proposal;
    if (!proposal) throw new Error('dev gateway: an operation needs a proposal');
    return {
      contractVersion: '1.0',
      operationId: conversation.operationId,
      operationKey: `booking.change-${conversation.caseId.slice(-8)}-1`,
      companyId: conversation.companyId,
      caseId: conversation.caseId,
      proposalId: proposal.proposalId,
      action: 'booking.update',
      parametersDigest: proposal.parametersDigest,
      requestedAt: now,
      status,
      statusDetail,
      attempts: [
        {
          attemptNumber: 1,
          operationKey: `booking.change-${conversation.caseId.slice(-8)}-1`,
          startedAt: now,
          finishedAt: now,
          outcome: status === 'confirmed' ? 'succeeded' : status === 'rejected' ? 'rejected' : status === 'unknown' ? 'unknown' : 'unknown',
        },
      ],
      ...(externalReference ? { externalReference } : {}),
      requiresReconciliation,
      connector: { connectorId: 'booking-sandbox', idempotentWrite: true, lookupSupported: true },
    };
  }

  private operationSummary(operation: Operation) {
    return {
      operationId: operation.operationId,
      status: operation.status,
      statusDetail: operation.statusDetail,
      ...(operation.externalReference ? { externalReference: operation.externalReference } : {}),
      requiresReconciliation: operation.requiresReconciliation,
    };
  }

  private reply(
    conversation: DevConversation,
    operation: Operation,
    text: string,
    now: string,
  ): OutboundMessage {
    return buildConciergeReply({
      companyId: conversation.companyId,
      caseId: conversation.caseId,
      to: { channel: 'web_chat', address: conversation.address },
      kind: 'readback',
      text,
      claim: resolutionClaimForOperation(operation),
      createdAt: now,
    });
  }

  private snapshot(conversation: DevConversation): CaseSnapshot {
    const verified = conversation.verification.status === 'succeeded';
    const serviceCase: ServiceCase = {
      contractVersion: '1.0',
      caseId: conversation.caseId,
      companyId: conversation.companyId,
      status: conversation.status,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
      workflow: 'update_booking',
      request: {
        summary: `Customer asked to move booking to ${conversation.slots.to.date} at ${conversation.slots.to.startTime}.`,
        details: { bookingId: DEV_BOOKING_ID },
      },
      primaryChannel: 'web_chat',
      owner: { kind: 'automation', claimVersion: 1, automationPaused: false },
      participants: [
        {
          participantId: conversation.participantId,
          actorId: conversation.actorId,
          role: 'customer',
          channelAddress: { channel: 'web_chat', address: conversation.address },
          ...(verified
            ? { verifiedAt: conversation.verification.completedAt ?? conversation.updatedAt, verificationId: conversation.verification.verificationId }
            : {}),
        },
      ],
      linkedChannels: verified
        ? [
            {
              channelAddress: { channel: 'web_chat', address: conversation.address },
              linkedAt: conversation.verification.completedAt ?? conversation.updatedAt,
              verificationId: conversation.verification.verificationId,
            },
          ]
        : [],
      verification: {
        verificationId: conversation.verification.verificationId,
        status: conversation.verification.status,
        expiresAt: conversation.verification.expiresAt,
      },
      decisions: conversation.decision
        ? [
            {
              decisionId: conversation.decision.decisionId,
              outcome: conversation.decision.outcome,
              policyVersion: conversation.decision.policy.version,
            },
          ]
        : [],
      pendingActions: conversation.operations.map((operation) => ({
        operationId: operation.operationId,
        action: operation.action,
        status: operation.status,
        requiresReconciliation: operation.requiresReconciliation,
      })),
      lastConfirmedStep: conversation.lastStep,
    };

    return caseSnapshotSchema.parse({
      contractVersion: '1.0',
      snapshotAt: conversation.updatedAt,
      actors: [
        {
          contractVersion: '1.0',
          actorId: conversation.actorId,
          companyId: conversation.companyId,
          kind: 'customer',
          authenticatedAt: conversation.createdAt,
          identityAssurance: verified ? 'challenge_verified' : 'contact_evidence',
          ...(verified ? { verificationId: conversation.verification.verificationId } : {}),
          authorities: [
            { resourceType: 'booking', resourceId: DEV_BOOKING_ID, permissions: ['read', 'write'] },
          ],
        },
      ],
      case: serviceCase,
      ...(conversation.verification ? { verification: conversation.verification } : {}),
      ...(conversation.proposal ? { proposal: conversation.proposal } : {}),
      ...(conversation.decision ? { decision: conversation.decision } : {}),
      operations: conversation.operations,
      messages: conversation.messages.slice(-200),
    });
  }
}
