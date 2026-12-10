import { randomUUID } from 'node:crypto';

import { isConciergePersistenceError } from '@teekirol/db';
import {
  buildConciergeReply,
  ChatIntakeNotAdmittedError,
  ChatIntakeUnavailableError,
  deterministicUuid,
  maskResourceId,
  resolutionClaimForOperation,
  webChatMessageId,
  type BookingChangeQuote,
  type BookingConnector,
  type ChatIntakeAcceptInput,
  type ChatIntakeResult,
  type ChatSession,
  type ChatOption,
} from '@teekirol/integrations';
import type {
  ActionKind,
  ActionProposal,
  AuthenticatedActor,
  AuthoritativeQuote,
  CaseSnapshot,
  ChannelAddress,
  Confirmation,
  InboundMessage,
  Operation,
  OutboundMessage,
  OutboundProducer,
  PolicyDecision,
  ResolutionClaim,
  ServiceCase,
  Verification,
} from '@teekirol/shared-types';
import {
  CASE_ORIGIN_WRITER_GENERATION,
  createActionProposal,
  isVerifiedParticipant,
  observeOperation,
  parametersDigest,
} from '@teekirol/shared-types';
import {
  createApprovalRequest,
  ExecutionConflictError,
  ExecutionStateError,
  ExecutionUnavailableError,
  type PolicyRegistry,
} from '@teekirol/workflow-engine';

import { mintVerifiedActor } from '../cases/authorization.js';
import { sessionBindingFor } from '../coordination/hmac.js';
import type { VerifiedCaseContext } from '../coordination/ports.js';
import type { CaseIdentityService } from '../cases/identity-service.js';
import type { VerificationRecord } from '../cases/ports.js';
import type { CheckedInboundResolver } from '../guardrails/content-gate.js';
import type { HandoffIntakeService, RequestHandoffInput } from '../handoffs/handoff-intake.service.js';
import {
  ChatConversationUnavailableError,
  type ChatCaseGateway,
  type ChatConfirmationResult,
  type ChatConversationState,
  type ChatRetryVerification,
  type ChatVerificationResult,
} from '../channels/web-chat/ports.js';
import { AssistantRejectedError, AssistantUnavailableError, type AssistantClient, type AssistantTurnResult } from './assistant.js';
import {
  authoritativeQuoteFrom,
  availabilityWindow,
  readBookingFacts,
  type LiveBookingFacts,
} from './booking-facts.js';
import type { DurableChatSessionStore, PendingProofRetry } from './chat-session-store.js';
import type { ConciergeConfig } from './config.js';
import { allowsLegacyBooking, currentProposalForCase, type ConciergeRepositories } from './repositories.js';
import type { ExecutionWiring } from './execution.js';

/**
 * The real case gateway behind the customer web chat channel.
 *
 * One message walks the slice the pilot has to prove:
 *
 *   inbound delivery (deduplicated) → case + scoped verification → authorised live read
 *   → AI proposal grounded in the read → versioned policy decision → exact confirmation
 *   → one conditional, idempotent backend write → reply from the operation record
 *
 * The rules it does not own and does not re-implement:
 * - identity and authority: `CaseIdentityService` (C) mints the actor, links the channel,
 *   enforces attempts, expiry and resource scope, and answers whether this conversation may
 *   read or write this booking;
 * - policy: `PolicyRegistry` (D) decides allow/deny/require_approval for the confirmed
 *   parameters;
 * - dispatch: `ExecutionService` (E) revalidates everything inside the claim transaction and
 *   owns retries, leases and reconciliation;
 * - conversation: `apps/ai-service` (F) interprets the message and phrases replies, and is
 *   given only the authorised context assembled here.
 *
 * Nothing here reads an environment variable, and no reply is written before the record it
 * cites exists: a confirmation reply always cites the operation the database holds.
 */

/**
 * The platform booking gate, called after the business policy allows a proposal.
 *
 * It records the authoritative fixture quote bound to the proposal and appends the platform
 * decision; a refusal means the proposal must not be confirmed or dispatched.
 */
export interface ProposalQuoteGuard {
  recordQuote(input: {
    readonly proposal: ActionProposal;
    readonly quote: AuthoritativeQuote | null;
    readonly now: string;
    readonly correlationId: string;
  }): Promise<{ readonly allowed: boolean; readonly reasonCodes: readonly string[] }>;
}

/**
 * A held inbound message about to be processed after verification.
 *
 * A conversation resumed after verification can carry a message the application stored when
 * no revision governed it at all, or under a revision that has since been tightened. Its text
 * never reaches the model as recorded: it is decided first, under the revision in force, and
 * only the admitted projection is used.
 */
export interface HeldInboundReviewInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly messageId: string;
  readonly address: string;
  readonly text: string;
  readonly at: string;
}

export type HeldInboundVerdict =
  | { readonly kind: 'keep'; readonly text: string }
  | { readonly kind: 'withhold'; readonly detail: string }
  /** The guard could not decide just now; the message is not processed. */
  | { readonly kind: 'unavailable' };

export interface HeldInboundGuard {
  reviewHeldInbound(input: HeldInboundReviewInput): Promise<HeldInboundVerdict>;
}

export interface ConciergeChatGatewayOptions {
  readonly config: ConciergeConfig;
  readonly repositories: ConciergeRepositories;
  readonly identity: CaseIdentityService;
  readonly execution: ExecutionWiring;
  readonly policy: PolicyRegistry;
  readonly connector: BookingConnector;
  readonly assistant: AssistantClient;
  readonly sessions: DurableChatSessionStore;
  readonly handoffs: HandoffIntakeService;
  readonly clock: { now(): string };
  readonly log?: (line: string) => void;
  /**
   * The server-only read of the content admitted for one conversation and delivery. The pilot
   * always supplies it: intake writes a message only from the checkpoint this resolver returns,
   * so no caller-supplied text is ever accepted.
   */
  readonly guard: CheckedInboundResolver;
  /** The platform booking gate. The pilot always supplies it. */
  readonly proposalGuard?: ProposalQuoteGuard;
  /**
   * The guard for a held message, legacy or previously checkpointed. Absent means no held
   * turn is processed: the gateway never hands stored text to the model on the strength of
   * an older revision.
   */
  readonly heldInbound?: HeldInboundGuard;
}

const WORKFLOW = 'update_booking' as const;
const ACTION: ActionKind = 'booking.update';
type VerifyChatInput = Parameters<ChatCaseGateway['verify']>[0];

/**
 * What this adapter says when the case it was pointed at is not one it may book.
 *
 * It is the sentence the gateway already answers a request that does not belong to this
 * conversation with, so nothing new is promised and nothing about the case leaks: no origin,
 * no classification, no reference and no transfer. In particular it makes no claim that an
 * adviser has been notified: a case the partner API owns is read, replied to and handed off by
 * its own v1 gateway, which does not exist yet, so no such notification was ever made here.
 */
const NOT_OUR_BOOKING_TEXT = 'That request is not available in this conversation.';

interface Resumed {
  readonly kind: 'resumed';
  readonly serviceCase: ServiceCase;
  readonly actor: AuthenticatedActor;
  readonly verification: Verification;
}

/**
 * The case a file-backed conversation belongs to, as one decision over that case's origin.
 *
 * `attached` and `found` are the two ways a conversation can already name a case: the durable
 * session record carries it, or a case is registered as a participant at the conversation's own
 * address. Both are admitted only when the stored origin proves the legacy web-chat booking
 * capability. `refused` is a case this adapter must not work on, and it is deliberately not the
 * same answer as `none`: a refused conversation is not a conversation without a case, so the
 * caller must not answer it by opening a new legacy case beside the one that refused.
 */
type SessionCaseCandidate =
  | { readonly kind: 'attached'; readonly caseId: string }
  | { readonly kind: 'found'; readonly caseId: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'refused' };

export class ConciergeChatGateway implements ChatCaseGateway {
  private readonly options: ConciergeChatGatewayOptions;
  private readonly log: (line: string) => void;

  constructor(options: ConciergeChatGatewayOptions) {
    this.options = options;
    this.log = options.log ?? ((line) => console.log(line));
  }

  private get config(): ConciergeConfig {
    return this.options.config;
  }

  private get repositories(): ConciergeRepositories {
    return this.options.repositories;
  }

  private address(session: ChatSession): ChannelAddress {
    return { channel: 'web_chat', address: session.address };
  }

  // ---------------------------------------------------------------- conversation state

  async load(input: { session: ChatSession; now: string }): Promise<ChatConversationState> {
    try {
      return await this.loadConversation(input);
    } catch (error) {
      if (error instanceof ChatConversationUnavailableError) throw error;
      throw new ChatConversationUnavailableError(
        error instanceof Error ? { cause: error } : undefined,
      );
    }
  }

  private async loadConversation(input: { session: ChatSession; now: string }): Promise<ChatConversationState> {
    const caseId = await this.caseIdFor(input.session);
    if (caseId === null) return { kind: 'no_case' };

    const serviceCase = await this.repositories.readCase(this.config.companyId, caseId);
    if (serviceCase === null) return { kind: 'no_case' };

    const resumed = await this.resume(input.session, caseId, input.now, 'read');
    const storedRetry = await this.options.sessions.pendingProofRetry(input.session.sessionId);
    if (resumed.kind !== 'resumed') {
      const latest = await this.repositories.latestVerification(this.config.companyId, caseId);
      const canRequestNewCode = this.canRenewVerification(latest, input.session, serviceCase, input.now);
      const retryVerification = storedRetry === null
        ? null
        : await this.pendingRetryFor(input.session, serviceCase, storedRetry, latest, false, input.now);
      return {
        kind: 'locked',
        caseId,
        workflow: serviceCase.workflow,
        scope: {
          resourceType: 'booking',
          resourceSuffix: maskResourceId(this.bookingIdOf(serviceCase)),
          actions: [ACTION],
        },
        ...(canRequestNewCode ? { canRequestNewCode } : {}),
        ...(retryVerification === null ? {} : { retryVerification }),
        detail: canRequestNewCode
          ? 'Your verification expired. Request a new code to see your conversation.'
          : resumed.kind === 'verification_required'
            ? 'This request is already in progress. Confirm it is you before I can show the details.'
            : 'This request is not available in this conversation. Confirm it is you, or ask for an adviser.',
      };
    }

    const snapshot = await this.repositories.readCaseSnapshot(this.config.companyId, caseId, input.now, 'latest');
    if (snapshot === null) return { kind: 'no_case' };
    const retryVerification = storedRetry === null
      ? null
      : await this.pendingRetryFor(
        input.session,
        serviceCase,
        storedRetry,
        await this.repositories.latestVerification(this.config.companyId, caseId),
        true,
        input.now,
      );
    return {
      kind: 'visible',
      snapshot,
      options: this.optionsFor(snapshot),
      ...(retryVerification === null ? {} : { retryVerification }),
    };
  }

  /**
   * The customer's own retry this conversation may still be offered, or nothing.
   *
   * The record is a routing reference, never authority: it is offered only while the session,
   * the address, the case and the challenge it was written for are the ones in force, and only
   * before the challenge deadline and the recorded one pass. A pending challenge is offered
   * without resource authority because nothing has settled — the retry only re-presents the
   * customer's own submission for the open challenge. A settled one is offered only while this
   * session still reads the case, the exact submission that settled is still the recorded
   * success, and the held turn it resumed has not been dealt with: once the reply exists the
   * held link is cleared, so completion, expiry, another challenge, another session and lost
   * scope all answer nothing.
   */
  private async pendingRetryFor(
    session: ChatSession,
    serviceCase: ServiceCase,
    stored: PendingProofRetry,
    latest: VerificationRecord | null,
    readAuthorized: boolean,
    now: string,
  ): Promise<ChatRetryVerification | null> {
    if (stored.caseId !== serviceCase.caseId || stored.address !== session.address || stored.action !== ACTION) return null;
    if (latest === null || latest.verification.verificationId !== stored.verificationId) return null;
    if (latest.channelAddress.channel !== 'web_chat' || latest.channelAddress.address !== session.address) {
      return null;
    }
    if (Date.parse(now) >= Date.parse(stored.expiresAt)) return null;
    if (Date.parse(now) >= Date.parse(latest.verification.expiresAt)) return null;
    const offer: ChatRetryVerification = {
      caseId: serviceCase.caseId,
      action: ACTION,
      submissionId: stored.submissionId,
    };

    if (latest.verification.status === 'pending') {
      // The challenge is still open, so the offer turns on this submission's own slot. With no
      // slot, a slot still waiting or a recorded mismatch whose typed acknowledgement is still
      // owed, the durable offer stands: it only re-presents the customer's submission for the
      // open challenge. A slot this submission durably settled without a verdict is the one case
      // that retires it — repeating that reference can never decide anything — so the normal
      // healthy verification form presents a fresh reference instead.
      const slot = await this.repositories.verifications.attemptOutcomeForSubmission({
        companyId: this.config.companyId,
        verificationId: latest.verification.verificationId,
        submissionId: stored.submissionId,
      });
      const settledWithoutVerdict = slot !== null && slot.outcome !== 'pending' && slot.outcome !== 'mismatched';
      return settledWithoutVerdict ? null : offer;
    }
    if (latest.verification.status !== 'succeeded' || !readAuthorized) return null;

    const exact = await this.repositories.hasSuccessfulProofSubmission({
      companyId: this.config.companyId,
      verificationId: latest.verification.verificationId,
      submissionId: stored.submissionId,
    });
    if (!exact) return null;
    const held = await this.repositories.messages.findHeldInbound(
      this.config.companyId,
      session.address,
      latest.verification.verificationId,
    );
    if (held?.caseId === serviceCase.caseId) return offer;
    const completedAt = latest.verification.completedAt;
    if (completedAt === undefined) return null;
    if (!this.legacyHeldApplies(session, serviceCase, latest.verification)) return null;
    const legacy = await this.repositories.messages.findLegacyHeldInbound(
      this.config.companyId,
      serviceCase.caseId,
      session.address,
      completedAt,
    );
    return legacy === null ? null : offer;
  }

  // ------------------------------------------------------------------------ inbound

  /**
   * Accept one submission under the content the platform already admitted for it.
   *
   * The submission names the conversation it was resolved to, and that name is only a lookup
   * key: the session record is re-read from the store, and the message, the tenant and the
   * conversation address must all agree with it. The text is taken from the checkpoint the
   * intake decision wrote for exactly this conversation and delivery — never from the caller's
   * copy — so a direct caller, a hand-built message or content admitted for another delivery
   * cannot become an accepted message. This is the only evaluation point: the guard has
   * already decided, and nothing is decided a second time here.
   *
   * What it does decide is whether this conversation may carry a case at all. The case's own
   * origin, never the session record's claim or the submission's, is asserted under the same
   * conversation lock before the first write, and a case this adapter does not serve ends the
   * acceptance instead of being replaced by a newly opened legacy one.
   */
  async accept(input: ChatIntakeAcceptInput): Promise<ChatIntakeResult> {
    const { message } = input;
    return this.repositories.messages.withChatSession(message.companyId, message.from.address, async () => {
      const session = await this.options.sessions.find(input.sessionId);
      if (
        session === null ||
        session.sessionId !== input.sessionId ||
        session.companyId !== message.companyId ||
        session.companyId !== this.config.companyId ||
        session.address !== message.from.address
      ) {
        throw new ChatIntakeNotAdmittedError();
      }

      // Which case this conversation belongs to is decided first, under this conversation's own
      // lock and before the checkpoint is resolved: a file session left attached to a case this
      // adapter does not serve, or a case already registered at this conversation's address whose
      // origin refuses the legacy path, ends the acceptance here. No checkpoint is read, no
      // inbound row is stored, no case is attached, no reply is written and no model is asked,
      // and the refusal cannot become a new, privileged legacy case: a refused case is not the
      // same answer as a conversation that has none.
      const target = await this.sessionCaseCandidate(session);
      if (target.kind === 'refused') throw new ChatIntakeNotAdmittedError();

      const admitted = await this.resolveCheckedInbound(session, message);
      // Intake hands the writer a conversation, a delivery and an instant. The tenant, the
      // contract message id, the sender, the case and the text are resolved from the session
      // record and the recorded checkpoint inside the repository, so nothing the caller
      // assembled is carried into the stored message.
      const delivery = await this.repositories.messages.recordInbound({
        sessionId: session.sessionId,
        clientMessageId: message.delivery.deliveryId,
        receivedAt: this.options.clock.now(),
      });
      const stored = await this.repositories.messages.findInbound(session.companyId, delivery.messageId);
      if (stored === null) throw new Error('The inbound message could not be read back');

      // A message can already be stored against a case — written before this fence existed, or
      // by a conversation that has since crossed. Its own link is checked the same way, and a
      // crossed or unproven one is refused here: no attachment, no processing and, in
      // particular, not even the fixed refusal reply, which would otherwise be written into the
      // other gateway's case.
      if (stored.caseId !== undefined && !await this.bookingAllowedByOrigin(stored.caseId)) {
        throw new ChatIntakeNotAdmittedError();
      }

      if (delivery.kind === 'duplicate' && await this.repositories.messages.hasReplyTo(stored)) {
        const held = await this.repositories.messages.findInboundVerificationId(stored);
        if (held === null) return delivery;
        if (stored.caseId !== undefined) {
          const latest = await this.repositories.latestVerification(stored.companyId, stored.caseId);
          if (latest?.verification.verificationId === held && latest.verification.status === 'pending' &&
            Date.parse(latest.verification.expiresAt) >= Date.parse(this.options.clock.now())) {
            return delivery;
          }
        }
      }

      // The conversation joins the case it already resolved to: the case its stored message is
      // linked to, the case the session record is attached to, or the case that owns this
      // conversation's address. A conversation that resolved to no case at all — and only that
      // one — opens a new legacy case.
      const caseId = stored.caseId !== undefined
        ? stored.caseId
        : target.kind === 'attached'
          ? target.caseId
          : target.kind === 'found'
            ? await this.adoptCase(session, target.caseId)
            : null;
      // The address candidate was admitted before the message was stored, so failing to bind it
      // now is a refusal, not permission to open a second case beside the one that exists.
      if (caseId === null && target.kind !== 'none') throw new ChatIntakeNotAdmittedError();
      const serviceCase = caseId === null
        ? await this.openCase(stored, session)
        : await this.repositories.readCase(session.companyId, caseId);
      if (serviceCase === null) throw new Error('The inbound message has no matching case');

      // The message joins its case and the attachment decision that records the join commits in
      // one transaction, linked to the intake decision that admitted the content. A fault
      // leaves the message unattached, and a retry appends nothing a second time.
      const attached = await this.repositories.messages.attachToCase({
        companyId: session.companyId,
        caseId: serviceCase.caseId,
        messageId: stored.messageId,
        intakeDecisionId: admitted.decisionId,
        at: this.options.clock.now(),
        // The delivery is named by the session this gateway resolved and the client delivery it
        // accepted, not by anything the submission asserted: that is what lets an admission
        // written before message ids were recorded be attached by its exact scoped delivery.
        delivery: {
          sessionId: session.sessionId,
          address: session.address,
          clientMessageId: message.delivery.deliveryId,
        },
      });
      if (attached.kind === 'refused') throw new ChatIntakeNotAdmittedError();
      if (attached.kind === 'unavailable') throw new ChatIntakeUnavailableError();

      const reply = await this.processInbound(session, serviceCase, stored);
      return { messageId: stored.messageId, reply };
    });
  }

  /**
   * The admitted content for this conversation and delivery.
   *
   * A missing checkpoint is a delivery nothing decided, and an unreadable ledger is a
   * retryable fault; neither is an acceptance. The message the submission is about is derived
   * from the trusted conversation and delivery, and a recorded message id must agree with it,
   * so content admitted for another delivery cannot be spent here. A historical checkpoint
   * written before message ids were recorded carries none; it is compared through the same
   * derived id, so it is either this exact message or it is withheld.
   */
  private async resolveCheckedInbound(
    session: ChatSession,
    message: InboundMessage,
  ): Promise<{ readonly text: string; readonly decisionId: string }> {
    const deliveredMessageId = webChatMessageId({
      companyId: session.companyId,
      address: session.address,
      clientMessageId: message.delivery.deliveryId,
    });
    if (message.messageId !== deliveredMessageId) throw new ChatIntakeNotAdmittedError();
    const admitted = await this.options.guard.resumeInbound({
      companyId: session.companyId,
      sessionId: session.sessionId,
      clientMessageId: message.delivery.deliveryId,
    });
    if (admitted.kind === 'unavailable') throw new ChatIntakeUnavailableError();
    if (admitted.kind === 'not_committed') throw new ChatIntakeNotAdmittedError();
    if (admitted.messageId !== undefined && admitted.messageId !== deliveredMessageId) {
      throw new ChatIntakeNotAdmittedError();
    }
    return { text: admitted.text, decisionId: admitted.decisionId };
  }

  private async processInbound(
    session: ChatSession,
    serviceCase: ServiceCase,
    message: InboundMessage,
  ): Promise<OutboundMessage | undefined> {
    const { caseId } = serviceCase;
    const companyId = this.config.companyId;
    const finished = serviceCase.status === 'resolved' || serviceCase.status === 'closed';

    // The case's own origin is decided before anything below runs: before the handoff pause and
    // its status write, before the finished shortcut, and before the existing-confirmation
    // shortcut that would resume a stored confirmation and dispatch it. A case whose origin does
    // not prove this workflow — the partner API's, another channel's or unproven history — is
    // answered with the fixed refusal and no part of the legacy booking path is entered.
    if (!await this.bookingAllowedByOrigin(caseId)) {
      return this.blockedReply(session, message, serviceCase, message.delivery.receivedAt, NOT_OUR_BOOKING_TEXT);
    }

    // A person taking over stops automated writes for the whole conversation, whether the
    // handoff has been accepted yet or only requested. The case owner is the other signal:
    // an operator-claimed case must not be changed by the concierge behind their back.
    const handoffs = await this.repositories.handoffs.listForCase(companyId, caseId);
    const activeHandoff = handoffs.find((handoff) =>
      handoff.status === 'requested' || handoff.status === 'accepted' || handoff.status === 'in_progress',
    );
    const operatorOwned =
      serviceCase.owner.kind === 'operator' || serviceCase.owner.automationPaused;
    if (!finished && (activeHandoff !== undefined || operatorOwned || serviceCase.status === 'awaiting_operator')) {
      if (activeHandoff?.status === 'requested' && !operatorOwned && serviceCase.status !== 'awaiting_operator') {
        await this.repositories.cases.updateStatus(companyId, caseId, 'awaiting_operator', this.options.clock.now());
      }
      return this.reply(caseId, session, message, {
        text: 'An adviser is looking after this request and will reply here. Nothing else will be changed automatically.',
        claim: { kind: 'next_step', summary: 'An operator owns this case.' },
        kind: 'text',
      });
    }

    const proposalId = await this.repositories.messages.findInboundConfirmationProposalId(message);
    if (finished && proposalId === null) {
      return this.reply(caseId, session, message, {
        text: 'This request is finished. Choose Start a new chat to make another request.',
        claim: { kind: 'next_step', summary: 'The case is resolved.' },
        kind: 'text',
      });
    }

    const authorized = await this.resume(session, caseId, this.options.clock.now(), 'write');
    if (authorized.kind !== 'resumed') {
      return this.ensureVerification(session, serviceCase, message);
    }

    if (proposalId !== null) {
      const proposal = await this.repositories.proposals.findById(companyId, proposalId);
      if (proposal?.caseId !== caseId || proposal.confirmation === undefined) {
        throw new Error('The inbound confirmation could not be read back');
      }
      return this.dispatchInboundConfirmation(session, authorized, message, proposal, proposal.confirmation, true);
    }

    return this.runTurn(session, authorized, message);
  }

  // --------------------------------------------------------------------- verification

  async verify(input: VerifyChatInput): Promise<ChatVerificationResult> {
    if (input.session.companyId !== this.config.companyId) return this.notAvailable();
    // The verification read, the held request and the settlement commit share one session
    // scope. A failure anywhere in that scope is a retryable service failure, never a verdict
    // about the customer's answer and never an error detail the browser can read. The refusal
    // outcomes this path decides are returned, so they pass through untouched.
    try {
      return await this.repositories.messages.withChatSession(this.config.companyId, input.session.address, () =>
        this.verifySession(input),
      );
    } catch {
      throw new ChatIntakeUnavailableError();
    }
  }

  private async verifySession(input: VerifyChatInput): Promise<ChatVerificationResult> {
    const caseId = await this.caseIdFor(input.session);
    if (caseId === null || caseId !== input.caseId || input.action !== ACTION) return this.notAvailable();

    const serviceCase = await this.repositories.readCase(this.config.companyId, caseId);
    if (serviceCase === null) return this.notAvailable();
    if (input.resourceId !== undefined && input.resourceId !== this.bookingIdOf(serviceCase)) {
      return this.notAvailable();
    }

    const latest = await this.repositories.latestVerification(this.config.companyId, caseId);
    if ('requestNewCode' in input) {
      if (!this.canRenewVerification(latest, input.session, serviceCase, this.options.clock.now())) {
        return this.notAvailable();
      }
      return this.startChatVerification(input.session, serviceCase, 'expired');
    }
    if (latest === null) {
      // A verification is started when the first message arrives; if it is missing, start
      // one for the held request instead of failing the customer's attempt.
      return this.startChatVerification(input.session, serviceCase, 'failed');
    }

    // Settlement and the held turn commit separately. A retry by the same currently
    // authorized browser can finish the turn without spending another code attempt.
    if (latest.verification.status === 'succeeded') {
      if (latest.channelAddress.channel !== 'web_chat' || latest.channelAddress.address !== input.session.address) {
        return this.notAvailable();
      }
      let exact: boolean;
      try {
        exact = await this.repositories.hasSuccessfulProofSubmission({
          companyId: this.config.companyId,
          verificationId: latest.verification.verificationId,
          ...(input.submissionId === undefined ? {} : { submissionId: input.submissionId }),
        });
      } catch {
        throw new ChatIntakeUnavailableError();
      }
      const now = this.options.clock.now();
      if (exact && Date.parse(now) < Date.parse(latest.verification.expiresAt)) {
        const authorized = await this.resume(input.session, caseId, now, 'read');
        if (authorized.kind !== 'resumed' || authorized.verification.verificationId !== latest.verification.verificationId) {
          return this.notAvailable();
        }
        const verified = await this.finishVerification(input.session, authorized.serviceCase, latest.verification);
        // The attempt this retry names is the one that settled, so the record it came from is
        // done with. A distinct submission never reaches here, and a fault above leaves the
        // record in place for the next authorized try.
        await this.forgetPendingProofRetry(input.session, latest.verification.verificationId, input.submissionId);
        return verified;
      }
    }

    // A pending challenge this authorized same-address browser is about to answer is the only
    // attempt whose retry is remembered. Nothing about a renewal, a settled challenge or another
    // conversation's challenge can strand a held turn, so none of them records anything.
    await this.rememberPendingProofRetry(input, serviceCase, latest);

    const result = await this.options.identity.submitVerificationResult({
      companyId: this.config.companyId,
      verificationId: latest.verification.verificationId,
      response: input.code,
      presentedAddress: this.address(input.session),
      correlationId: `chat-verify-${caseId}`,
      // The browser's own opaque reference, when it sent one: it names this submission for the
      // terminal refusal the identity service may record, so a resend of the same form reads
      // the disposition already on record instead of appending a second one. A caller without
      // a reference gets a fresh one from the identity service.
      ...(input.submissionId === undefined ? {} : { submissionId: input.submissionId }),
    });

    switch (result.kind) {
      case 'verified': {
        const verified = await this.finishVerification(input.session, serviceCase, {
          ...latest.verification,
          status: 'succeeded',
          completedAt: result.verification.completedAt,
          attempts: { ...latest.verification.attempts, used: result.verification.attemptsUsed },
          // The stored grant carries the deadline it was actually applied against, which the
          // tenant's current lifetime may have narrowed. Reading back the pre-settlement instant
          // would show a deadline this verification no longer has.
          expiresAt: result.verification.expiresAt,
        });
        // The held turn is dealt with, so the retry has nothing left to finish. A fault above
        // is an outage, not an outcome: the record stays for the next authorized try.
        await this.forgetPendingProofRetry(input.session, latest.verification.verificationId, input.submissionId);
        return verified;
      }
      case 'incorrect_response': {
        const failed: ChatVerificationResult = {
          outcome: result.attemptsRemaining <= 0 ? 'locked' : 'failed',
          detail: result.recovery,
          verification: latest.verification,
          attemptsUsed: result.verification.attemptsUsed,
          attemptsLimit: this.config.verification.attemptLimit,
          expiresAt: result.verification.expiresAt,
        };
        // A decision about this exact submission is terminal, so its record is dropped. A retry
        // of an earlier or later submission matches nothing and clears nothing.
        await this.forgetPendingProofRetry(input.session, latest.verification.verificationId, input.submissionId);
        return failed;
      }
      case 'retry':
        throw new ChatIntakeUnavailableError();
      case 'denied': {
        const refusal = this.verificationFailure(result.reason, result.recovery, latest.verification);
        await this.forgetPendingProofRetry(input.session, latest.verification.verificationId, input.submissionId);
        return refusal;
      }
    }
  }

  /**
   * Remember the attempt about to be presented, when it can leave a held turn behind.
   *
   * Only a code submission against this conversation's own pending, unexpired challenge is
   * recorded, and only when the browser named its submission: a renewal starts a new challenge
   * instead of answering one, an already settled challenge is decided without a new attempt, and
   * a challenge addressed elsewhere is not this conversation's to retry. The reference is
   * routing metadata — never the proof — and carries no case, verification or resource grant.
   */
  private async rememberPendingProofRetry(
    input: VerifyChatInput,
    serviceCase: ServiceCase,
    latest: VerificationRecord,
  ): Promise<PendingProofRetry | null> {
    if (!('code' in input) || input.submissionId === undefined) return null;
    if (latest.verification.status !== 'pending') return null;
    if (latest.channelAddress.channel !== 'web_chat' || latest.channelAddress.address !== input.session.address) {
      return null;
    }
    const now = this.options.clock.now();
    if (Date.parse(now) >= Date.parse(latest.verification.expiresAt)) return null;
    try {
      return await this.options.sessions.recordPendingProofRetry({
        sessionId: input.session.sessionId,
        address: input.session.address,
        caseId: serviceCase.caseId,
        action: ACTION,
        submissionId: input.submissionId,
        verificationId: latest.verification.verificationId,
        expiresAt: latest.verification.expiresAt,
        recordedAt: now,
      });
    } catch {
      // Without the record the settled attempt could strand its held turn, so the attempt is not
      // presented at all: the customer gets the same fixed retryable outage.
      throw new ChatIntakeUnavailableError();
    }
  }

  /**
   * Drop the remembered retry once its exact attempt reached a deterministic end.
   *
   * Both references must match: a decision about a different submission or a different
   * challenge never clears the attempt still in progress.
   */
  private async forgetPendingProofRetry(
    session: ChatSession,
    verificationId: string,
    submissionId: string | undefined,
  ): Promise<void> {
    if (submissionId === undefined) return;
    await this.options.sessions.settlePendingProofRetry({
      sessionId: session.sessionId,
      verificationId,
      submissionId,
    });
  }

  private async finishVerification(
    session: ChatSession,
    serviceCase: ServiceCase,
    verification: Verification,
  ): Promise<ChatVerificationResult> {
    const { companyId, caseId } = serviceCase;
    await this.options.sessions.attachCase(session.sessionId, caseId);
    const held = await this.repositories.messages.findHeldInbound(companyId, session.address, verification.verificationId);
    if (held?.caseId === caseId) {
      // The held text was decided at intake, under the revision that was active then. It is
      // decided again here, before the model is given the turn: a tightened revision that now
      // refuses it withholds it, and an unchanged revision replays the one recorded decision.
      const admitted = await this.reviewHeldInbound(serviceCase, session, held);
      if (admitted === null) {
        await this.withholdHeldTurn(session, serviceCase, held);
      } else {
        await this.processInbound(session, serviceCase, admitted);
      }
    } else if (serviceCase.status !== 'resolved' && serviceCase.status !== 'closed' && verification.completedAt) {
      // The original channel link keeps the first challenge ID across renewals. It
      // identifies first-verification retries even after the participant was linked.
      // A legacy held row predates intake decisions, so resuming one is a turn this adapter
      // would run: the case's origin is checked before the row is looked up and before the
      // message is reviewed, so a case this adapter may not book never resurrects one.
      if (
        this.legacyHeldApplies(session, serviceCase, verification) &&
        await this.bookingAllowedByOrigin(caseId)
      ) {
        const legacy = await this.repositories.messages.findLegacyHeldInbound(companyId, caseId, session.address, verification.completedAt);
        if (legacy !== null) {
          const admitted = await this.reviewHeldInbound(serviceCase, session, legacy);
          if (admitted === null) {
            await this.withholdHeldTurn(session, serviceCase, legacy);
          } else {
            await this.processInbound(session, serviceCase, admitted);
          }
        }
      }
    }
    return {
      outcome: 'verified',
      detail: 'Thanks. You can see your conversation now.',
      verification,
      attemptsUsed: verification.attempts.used,
      attemptsLimit: verification.attempts.limit,
      expiresAt: verification.expiresAt,
    };
  }

  /**
   * Decide a held message under the revision in force, before a turn reads it.
   *
   * Both held shapes reach here: a legacy row that predates intake decisions entirely, and a
   * message the guarded intake recorded under the revision of that moment. Neither carries
   * authority now. The review is keyed by the message's own identity, so an unchanged
   * revision replays the decision it recorded and a tightened one decides the text again.
   * A refusal means the stored text is not given to the model; the caller tells the customer
   * instead, without repeating what they wrote. A guard fault (`unavailable`) is different: it
   * says nothing about the text, so it is raised as a retryable intake fault and the held turn
   * is left untouched for a later attempt. Without a configured guard the message is withheld.
   */
  private async reviewHeldInbound(
    serviceCase: ServiceCase,
    session: ChatSession,
    message: InboundMessage,
  ): Promise<InboundMessage | null> {
    const review = this.options.heldInbound;
    if (review === undefined) {
      this.log(
        `concierge chat: no held-inbound guard is configured, so the held message in case ${serviceCase.caseId} was not processed`,
      );
      return null;
    }
    const verdict = await review.reviewHeldInbound({
      companyId: serviceCase.companyId,
      caseId: serviceCase.caseId,
      messageId: message.messageId,
      address: session.address,
      text: message.text,
      at: this.options.clock.now(),
    });
    if (verdict.kind === 'keep') return { ...message, text: verdict.text };
    // A fault while deciding the held turn is retryable: surfacing it keeps the turn held, so a
    // temporary ledger problem neither publishes a replacement turn nor finishes the held one.
    if (verdict.kind === 'unavailable') throw new ChatIntakeUnavailableError();
    // The reason code is a bounded contract value; the message text is never logged.
    this.log(
      `concierge chat: the held message in case ${serviceCase.caseId} was not processed (${verdict.kind})`,
    );
    return null;
  }

  /**
   * Tell the customer, in fixed copy, that a held message could not be checked.
   *
   * The sentence is the gateway's own and carries no part of the stored text; it is published
   * through the same reply path as every other message, so it passes the current revision.
   */
  private async withholdHeldTurn(
    session: ChatSession,
    serviceCase: ServiceCase,
    message: InboundMessage,
  ): Promise<void> {
    await this.reply(serviceCase.caseId, session, message, {
      text: 'I could not check your earlier message under the current privacy policy. Please send your request again.',
      claim: { kind: 'next_step', summary: 'An earlier message was withheld under the current content policy.' },
      kind: 'text',
      heldVerificationId: serviceCase.verification?.verificationId ?? undefined,
    });
  }

  private hasVerifiedParticipant(session: ChatSession, serviceCase: ServiceCase): boolean {
    return serviceCase.participants.some((participant) =>
      participant.channelAddress.channel === 'web_chat' &&
      participant.channelAddress.address === session.address &&
      isVerifiedParticipant(participant),
    );
  }

  /**
   * Whether this session may still be offered a legacy held turn for this verification.
   *
   * The original channel link keeps the first challenge ID across renewals. It identifies
   * first-verification retries even after the participant was linked.
   */
  private legacyHeldApplies(session: ChatSession, serviceCase: ServiceCase, verification: Verification): boolean {
    const firstLink = serviceCase.linkedChannels.find((link) =>
      link.channelAddress.channel === 'web_chat' && link.channelAddress.address === session.address,
    );
    return firstLink?.verificationId === verification.verificationId || !this.hasVerifiedParticipant(session, serviceCase);
  }

  private canRenewVerification(
    latest: VerificationRecord | null,
    session: ChatSession,
    serviceCase: ServiceCase,
    now: string,
  ): boolean {
    if (latest === null || latest.channelAddress.channel !== 'web_chat' ||
      latest.channelAddress.address !== session.address || Date.parse(now) < Date.parse(latest.verification.expiresAt)) {
      return false;
    }
    const { status, attempts } = latest.verification;
    return status === 'succeeded' ||
      ((status === 'pending' || status === 'expired') && attempts.used === 0 && this.hasVerifiedParticipant(session, serviceCase));
  }

  private async startChatVerification(
    session: ChatSession,
    serviceCase: ServiceCase,
    outcome: 'expired' | 'failed',
  ): Promise<ChatVerificationResult> {
    const started = await this.options.identity.startVerification({
      companyId: this.config.companyId,
      caseId: serviceCase.caseId,
      workflow: WORKFLOW,
      resourceType: 'booking',
      resourceId: this.bookingIdOf(serviceCase),
      actions: [ACTION],
      presentedAddress: this.address(session),
      correlationId: `chat-verify-${serviceCase.caseId}`,
    });
    if (started.kind !== 'started') {
      // An unavailable verification provider or an unreadable tenant verification setting is a
      // retryable outage, not a refusal the customer can act on: the adapter names it so the
      // caller can tell the customer to try again shortly instead of record a failed decision.
      if (started.reason === 'provider_unavailable' || started.reason === 'settings_unavailable') {
        throw new ChatIntakeUnavailableError();
      }
      return this.verificationFailure(started.reason, started.recovery);
    }
    return {
      outcome,
      detail: started.deliveryHint
        ? `I sent a new code to ${started.deliveryHint}. Enter it to continue.`
        : 'I sent a new code. Enter it to continue.',
      verification: null,
      attemptsUsed: 0,
      attemptsLimit: this.config.verification.attemptLimit,
      expiresAt: started.verification.expiresAt,
    };
  }

  // ------------------------------------------------------------------------ confirmation

  async confirm(input: {
    session: ChatSession;
    caseId: string;
    proposalId: string;
    parametersDigest: string;
    now: string;
  }): Promise<ChatConfirmationResult> {
    const caseId = await this.caseIdFor(input.session);
    if (caseId === null || caseId !== input.caseId) {
      return this.blocked('request_unavailable', 'That request is not available in this conversation.');
    }
    // A direct confirmation is decided against the case's origin before the proposal, the policy
    // decision, the quote or the operation is read, so a case this adapter may not book never
    // reaches the work below even if it holds a proposal, a decision and an approval.
    if (!await this.bookingAllowedByOrigin(caseId)) {
      return this.blocked('request_unavailable', NOT_OUR_BOOKING_TEXT);
    }

    const proposal = await this.repositories.proposals.findById(this.config.companyId, input.proposalId);
    if (proposal === null || proposal.caseId !== caseId) {
      return this.blocked('request_unavailable', 'That request is not available in this conversation.');
    }
    if (
      (proposal.status !== 'awaiting_confirmation' && proposal.status !== 'proposed' && proposal.status !== 'confirmed') ||
      proposal.parametersDigest !== input.parametersDigest ||
      parametersDigest(proposal.parameters) !== input.parametersDigest
    ) {
      return {
        outcome: 'parameters_changed',
        detail: 'The details changed since you looked. Check the current details and confirm again.',
        operation: null,
        blockedReason: { code: 'parameters_changed', detail: 'The confirmed parameters are out of date.' },
      };
    }

    const resumed = await this.resume(input.session, caseId, input.now, 'write');
    if (resumed.kind !== 'resumed') {
      return this.blocked('verification_required', 'Confirm it is you before this change is submitted.');
    }

    const decision = await this.repositories.latestDecision(this.config.companyId, proposal.proposalId);
    if (decision === null) {
      return this.blocked('policy_not_allowing', 'This change has no current policy decision. Reload and try again.');
    }
    if (decision.outcome === 'deny' || decision.outcome === 'review') {
      return this.blocked('policy_not_allowing', 'Company policy does not allow this change automatically.');
    }
    if (decision.outcome === 'require_approval') {
      const existing = await this.repositories.approvals.findForProposal(this.config.companyId, proposal.proposalId);
      if (existing === null || existing.status !== 'approved') {
        return {
          outcome: 'blocked',
          detail: 'This change needs approval from an adviser before it can be made.',
          operation: null,
          blockedReason: { code: 'awaiting_approval', detail: 'The change is waiting for approval.' },
        };
      }
    }

    // A proposal that already carries a confirmation is a replay of work this customer has
    // already done: the verification behind it is on the case's record and is never replaced.
    // Only the confirmation this request is the first to record names the authority it was
    // made under, so the confirmation transaction can capture it as it stands.
    const firstConfirmation = proposal.confirmation === undefined;
    let confirmation =
      proposal.confirmation ??
      {
        contractVersion: '1.0' as const,
        confirmationId: deterministicUuid(`confirmation:${proposal.proposalId}:${proposal.parametersDigest}`),
        proposalId: proposal.proposalId,
        parametersDigest: proposal.parametersDigest,
        confirmedBy: { actorId: resumed.actor.actorId, kind: 'customer' as const },
        confirmedAt: input.now,
        channel: 'web_chat' as const,
        materialEffects: this.materialEffects(proposal),
      };

    try {
      confirmation = await this.repositories.cases.recordConfirmation(
        confirmation,
        firstConfirmation
          ? { caseId, verification: resumed.verification, action: proposal.action }
          : undefined,
      );
    } catch (error) {
      this.log(`concierge chat: confirmation was refused for ${proposal.proposalId}: ${describe(error)}`);
      return this.blocked('confirmation_refused', 'The details changed. Reload and confirm the current details.');
    }

    const result = await this.dispatch(input.session, resumed, proposal, confirmation, input.now);
    if (result.outcome === 'blocked') await this.recordRefusalReply(caseId, input.session, result);
    return result;
  }

  // ------------------------------------------------------------------------------ reads

  /**
   * Whether this case's own origin permits the workflow this adapter runs.
   *
   * The check reads the immutable origin row the case was created with, through the store's
   * origin repository, and requires it to be both positively proven and above the booking
   * ceiling this workflow needs. Every other answer refuses:
   *
   * - a `conversations_v1` case belongs to the partner API. It is read, replied to and handed
   *   off, and it is never booked through the legacy path, whatever arrived first: an attached
   *   file session, a name the caller supplied, or the customer's own private address;
   * - another established channel (`legacy_channel`) is read-only here unless its own case and
   *   operation chain proved it already executed a booking change;
   * - history classified `ambiguous`, and a case with no origin row at all, was never proven,
   *   so nothing below is allowed to act on it.
   *
   * This is the application-layer half of the fence. The transactions that actually write —
   * prepare, confirmation, approval, effect claim, reconciliation and projection — take the
   * same decision again from their own locks, so a case cannot be booked by an entry point that
   * skipped this read. The checked inbound writer takes it again too, under its own transaction,
   * through the same predicate: a case that a session record merely names is never used as the
   * case an inbound message is stored against.
   */
  private async bookingAllowedByOrigin(caseId: string): Promise<boolean> {
    return allowsLegacyBooking(await this.repositories.caseOrigin(this.config.companyId, caseId));
  }

  /**
   * Which case this file-backed conversation belongs to, and whether this adapter may work on it.
   *
   * The answer is read from the durable session record and from the case's own origin, never from
   * the request the caller built. Nothing is written here, so one read can gate an acceptance
   * before its first write while the binding of a `found` case still happens only once the
   * message is known to be admitted.
   */
  private async sessionCaseCandidate(session: ChatSession): Promise<SessionCaseCandidate> {
    if (session.companyId !== this.config.companyId) return { kind: 'refused' };
    const stored = await this.options.sessions.find(session.sessionId);
    if (stored === null || stored.companyId !== session.companyId || stored.address !== session.address) {
      return { kind: 'refused' };
    }
    if (stored.caseId !== undefined) {
      // A file session can be left attached to a case this adapter must not work on. The case
      // is still the conversation's to read, but it is the partner API's gateway — not this
      // one — that serves it, so the attachment resolves to a refusal instead of to a case
      // this path would verify, propose against, confirm and dispatch.
      return await this.bookingAllowedByOrigin(stored.caseId)
        ? { kind: 'attached', caseId: stored.caseId }
        : { kind: 'refused' };
    }
    const found = await this.repositories.findCaseIdByAddress(
      this.config.companyId,
      'web_chat',
      stored.address,
    );
    if (found === null) return { kind: 'none' };
    // The same rule in the reverse direction. Naming a case's private address is not evidence
    // that this conversation is that case's: a case whose origin this adapter may not book is
    // never adopted, so no session is bound to it and no confirmation it holds is resumed.
    return await this.bookingAllowedByOrigin(found)
      ? { kind: 'found', caseId: found }
      : { kind: 'refused' };
  }

  /** Bind this conversation to the case already registered at its address. */
  private async adoptCase(session: ChatSession, caseId: string): Promise<string | null> {
    const attached = await this.options.sessions.attachCase(session.sessionId, caseId);
    return attached?.caseId ?? null;
  }

  /**
   * The case this conversation belongs to, for the read-only entry points.
   *
   * A refused case answers `null` here, so no snapshot, proposal or challenge is read from it.
   * Acceptance cannot use this shape: it has to tell a refused case apart from a conversation
   * with no case at all, which is why it resolves the candidate itself.
   */
  private async caseIdFor(session: ChatSession): Promise<string | null> {
    const candidate = await this.sessionCaseCandidate(session);
    if (candidate.kind === 'attached') return candidate.caseId;
    if (candidate.kind === 'found') return this.adoptCase(session, candidate.caseId);
    return null;
  }

  private bookingIdOf(serviceCase: ServiceCase): string {
    const details = serviceCase.request.details as Record<string, unknown> | undefined;
    const value = details?.bookingId;
    return typeof value === 'string' ? value : this.config.booking.bookingId;
  }

  private async resume(
    session: ChatSession,
    caseId: string,
    now: string,
    permission: 'read' | 'write',
  ): Promise<Resumed | { kind: 'verification_required' } | { kind: 'denied' }> {
    const serviceCase = await this.repositories.readCase(this.config.companyId, caseId);
    if (serviceCase === null) return { kind: 'denied' };
    const latest = await this.repositories.latestVerification(this.config.companyId, caseId);
    if (latest === null) return { kind: 'verification_required' };

    const outcome = await this.options.identity.resumeCase({
      companyId: this.config.companyId,
      caseId,
      resourceType: 'booking',
      resourceId: this.bookingIdOf(serviceCase),
      action: ACTION,
      presentedAddress: this.address(session),
      verificationId: latest.verification.verificationId,
      at: now,
    });
    if (outcome.kind === 'verification_required') return { kind: 'verification_required' };
    if (outcome.kind === 'denied') {
      // Never say why: a sibling booking, another company and an expired challenge all
      // answer the same way.
      return { kind: 'denied' };
    }

    const verification = latest.verification;
    const actor = mintVerifiedActor({ verification, authenticatedAt: verification.completedAt ?? now });
    const access = await this.options.identity.authorizeResourceAccess({
      companyId: this.config.companyId,
      caseId,
      workflow: WORKFLOW,
      resourceType: 'booking',
      resourceId: this.bookingIdOf(serviceCase),
      action: ACTION,
      permission,
      actor,
      verificationId: verification.verificationId,
      at: now,
    });
    if (!access.decision.allowed) {
      this.log(`concierge chat: access denied (${access.decision.reason}) for ${permission} on case ${caseId}: ${access.decision.detail}`);
      return { kind: 'denied' };
    }
    return { kind: 'resumed', serviceCase, actor, verification };
  }

  // ------------------------------------------------------------------------ the turn

  /**
   * The verified context the outreach endpoints act on.
   *
   * This is the same resume/authorise path a chat turn takes: the session is resolved
   * server-side, the case must be the one the session is bound to, and the actor and
   * verification come from the scoped verification record. The `coordination` service never
   * reads a case, actor or address from a request body, and the browser's bearer token is
   * reduced to a one-way binding before anything is stored.
   */
  async resolveCoordinationContext(input: {
    readonly session: ChatSession;
    readonly caseId: string;
    readonly permission: 'read' | 'write';
    readonly now: string;
  }): Promise<VerifiedCaseContext | null> {
    if (input.session.companyId !== this.config.companyId) return null;
    const boundCaseId = await this.caseIdFor(input.session);
    if (boundCaseId === null || boundCaseId !== input.caseId) return null;
    const resumed = await this.resume(input.session, boundCaseId, input.now, input.permission);
    if (resumed.kind !== 'resumed') return null;
    return {
      companyId: this.config.companyId,
      caseId: boundCaseId,
      actorId: resumed.actor.actorId,
      verificationId: resumed.verification.verificationId,
      verifiedAt: resumed.verification.completedAt ?? input.now,
      sessionBinding: sessionBindingFor(input.session.sessionId),
    };
  }

  private async runTurn(
    session: ChatSession,
    resumed: Resumed,
    message: InboundMessage,
  ): Promise<OutboundMessage | undefined> {
    const { serviceCase, actor, verification } = resumed;
    const caseId = serviceCase.caseId;
    const now = message.delivery.receivedAt;

    // The turn is the last application point before a proposal, a policy decision, an approval,
    // a quote binding and a confirmation are written, so the case's origin decides it here:
    // before the live read the proposal is grounded in, before the model drafts anything, and
    // before any of those side effects. A case this adapter may not book is answered with the
    // fixed refusal, and nothing was read from or written to the booking.
    if (!await this.bookingAllowedByOrigin(caseId)) {
      return this.blockedReply(session, message, serviceCase, now, NOT_OUR_BOOKING_TEXT);
    }

    const read = await readBookingFacts(this.options.connector, {
      companyId: this.config.companyId,
      caseId,
      bookingId: this.bookingIdOf(serviceCase),
      ...availabilityWindow(await this.bookingDate(serviceCase)),
      correlationId: `chat-turn-${message.messageId}`,
      policyVersion: this.config.policy.version,
    });

    if (read.kind !== 'read') {
      await this.handOff({
        caseId,
        requestedBy: { kind: 'automation' },
        reason: 'cannot_complete',
        nextStep:
          read.kind === 'not_found'
            ? 'The booking could not be found in the booking system. Check the booking id with the customer.'
            : `The booking system could not be read (${read.code}). Check availability and try the change manually.`,
      });
      return this.reply(caseId, session, message, {
        text: 'I cannot reach the booking system just now, so I have not changed anything. An adviser will pick this up and check it before anything happens.',
        claim: { kind: 'next_step', summary: 'The booking read was unavailable; an adviser will continue.' },
        kind: 'text',
      });
    }

    const proposalRows = await this.repositories.proposals.findForCase(this.config.companyId, caseId);
    const currentProposal = currentProposalForCase(proposalRows);
    const operations = await this.repositories.operations.listForCase(this.config.companyId, caseId);
    const handoff = await this.repositories.handoffs.findActive(this.config.companyId, caseId);

    let turn: AssistantTurnResult;
    try {
      turn = await this.options.assistant.turn({
        contractVersion: '1.0',
        companyId: this.config.companyId,
        caseId,
        messageId: message.messageId,
        channel: 'web_chat',
        sender: { channel: 'web_chat', address: session.address },
        text: message.text,
        requestedAt: now,
        actor,
        case: serviceCase,
        verification,
        ...(currentProposal === undefined ? {} : { proposal: currentProposal }),
        operations: operations.slice(-20),
        ...(handoff === null ? {} : { handoff }),
        live: read.facts,
      });
    } catch (error) {
      if (error instanceof AssistantRejectedError && error.code === 'reference_not_authorized') {
        return this.reply(caseId, session, message, {
          text: 'I can only help with the booking on this request. I have not changed anything.',
          claim: { kind: 'next_step', summary: 'The message cited a reference outside this case.' },
          kind: 'text',
        });
      }
      this.log(`concierge chat: the conversation service failed: ${describe(error)}`);
      if (turnFailureNeedsHandoff(error)) {
        await this.handOff({
          caseId,
          requestedBy: { kind: 'automation' },
          reason: 'cannot_complete',
          nextStep: 'The concierge could not draft a reply. Read the transcript and continue the request.',
        });
      }
      return this.reply(caseId, session, message, {
        text: 'I could not finish checking that just now, and nothing has been changed. An adviser can continue from here.',
        claim: { kind: 'next_step', summary: 'The conversation service was unavailable; the case needs a person.' },
        kind: 'text',
      });
    }

    // A handoff request is the customer asking for a person, or the service deciding that it
    // cannot continue. Either way no write happens.
    if (turn.intent.kind === 'request_handoff' || turn.kind === 'handoff') {
      await this.handOff({
        caseId,
        requestedBy:
          turn.intent.kind === 'request_handoff'
            ? { kind: 'customer', actorId: actor.actorId }
            : { kind: 'automation' },
        reason: turn.intent.kind === 'request_handoff' ? 'customer_request' : 'cannot_complete',
        requestSummary:
          (turn.customerMessage as { content?: { text?: string } } | null)?.content?.text ??
          serviceCase.request.summary,
      });
      const reply = await this.sendAssistantMessage(session, message, turn, serviceCase, {
        fallbackText: 'I have passed this to an adviser, who will reply here. Nothing has been changed.',
        fallbackClaim: { kind: 'next_step', summary: 'The customer asked for an adviser.' },
        now,
      });
      return reply;
    }

    // Record the proposal and its policy decision before any confirmation is accepted.
    let proposal = currentProposal;
    if (turn.proposal !== null) {
      const recorded = await this.recordProposal(turn, serviceCase, now, currentProposal);
      if (recorded === null) {
        return this.blockedReply(session, message, serviceCase, now, 'This change is no longer available. Check the current details before confirming.');
      }
      proposal = recorded;
    }

    if (turn.proposal !== null && proposal?.status === 'awaiting_confirmation') {
      const decision = await this.evaluate(proposal, now);
      if (decision === null) {
        return this.policyBlockedReply(session, message, serviceCase, now);
      }
      if (decision.outcome === 'deny' || decision.outcome === 'review') {
        await this.handOff({
          caseId,
          requestedBy: { kind: 'automation' },
          reason: decision.outcome === 'review' ? 'policy_review' : 'cannot_complete',
          nextStep: `Policy ${decision.policy.policyId} ${decision.policy.version} answered ${decision.outcome}. Review the request before any change.`,
        });
        return this.reply(caseId, session, message, {
          text: 'I cannot make this change automatically. An adviser will review it and continue with you here.',
          claim: { kind: 'next_step', summary: 'Company policy does not allow this change automatically.' },
          kind: 'text',
        });
      }
      if (decision.outcome === 'require_approval') {
        const approval = createApprovalRequest({
          decision,
          proposal,
          serviceCase: { companyId: this.config.companyId, caseId },
          now,
        });
        await this.repositories.cases.recordApproval(approval);
        await this.repositories.cases.updateStatus(this.config.companyId, caseId, 'awaiting_approval', now);
        return this.reply(caseId, session, message, {
          text: 'This change needs approval from a supervisor. I have sent it for approval and nothing has been charged yet.',
          claim: {
            kind: 'next_step',
            summary: 'The change is waiting for supervisor approval; nothing has been changed.',
          },
          kind: 'text',
        });
      }

      // Business policy allowed the change, so the platform gate binds its authoritative
      // per-slot quote. A proposal with no live slot quote, a changed fee or a fee above the
      // ceiling cannot be confirmed or dispatched afterwards.
      if (this.options.proposalGuard !== undefined) {
        const admitted = await this.options.proposalGuard.recordQuote({
          proposal,
          // The provider's own quote for exactly this destination, or `null` so the gate
          // refuses. Nothing here is derived, guessed or given a made-up validity.
          quote: this.authoritativeQuote(proposal, read.quotes, read.facts, now),
          now,
          correlationId: `chat-proposal-${proposal.proposalId}`,
        });
        if (!admitted.allowed) {
          this.log(
            `concierge chat: the platform booking gate refused proposal ${proposal.proposalId} (${admitted.reasonCodes.join(',')})`,
          );
          return this.blockedReply(
            session,
            message,
            serviceCase,
            now,
            'This change is no longer available. Check the current details before confirming.',
          );
        }
      }
    }

    // The service records an explicit confirmation only when the customer affirmed or the
    // browser confirmed. That confirmation is bound to the proposal digest.
    if (turn.confirmation !== null) {
      const confirmation = proposal === undefined ? null : this.confirmationFor(turn, proposal, actor, now);
      if (confirmation === null || proposal === undefined) {
        return this.blockedReply(session, message, serviceCase, now, 'The details changed. Check the new details and confirm again.');
      }
      try {
        await this.repositories.messages.recordInboundConfirmation(message, confirmation, {
          caseId,
          verification: resumed.verification,
          action: proposal.action,
        });
      } catch (error) {
        if (!isConciergePersistenceError(error)) throw error;
        this.log(`concierge chat: the confirmation was refused: ${describe(error)}`);
        return this.blockedReply(session, message, serviceCase, now, 'The details changed. Check the new details and confirm again.');
      }
      return this.dispatchInboundConfirmation(session, resumed, message, proposal, confirmation);
    }

    // Everything else is the service's own reply, which is already an outbound-message.
    return this.sendAssistantMessage(session, message, turn, serviceCase, {
      fallbackText: 'I have your request. Tell me which time you want and I will check it before changing anything.',
      fallbackClaim: { kind: 'answer_from_record', sourceRecord: read.facts.sourceRecord, readAt: read.facts.readAt },
      now,
    });
  }

  private async dispatchInboundConfirmation(
    session: ChatSession,
    resumed: Resumed,
    message: InboundMessage,
    proposal: ActionProposal,
    confirmation: Confirmation,
    recovering = false,
  ): Promise<OutboundMessage | undefined> {
    const { companyId, caseId } = proposal;
    const now = this.options.clock.now();
    // Both entries reach this method: a confirmation recognised in the turn that just ran, and a
    // stored confirmation this conversation is replaying. Neither may resume the operation, read
    // its result or report it on a case whose origin does not permit this workflow, so the check
    // comes before the recovery read and before the dispatch.
    if (!await this.bookingAllowedByOrigin(caseId)) {
      return this.blockedReply(session, message, resumed.serviceCase, now, NOT_OUR_BOOKING_TEXT);
    }
    if (recovering) {
      const operations = await this.repositories.operations.listForCase(companyId, caseId);
      const operation = operations.find((row) => row.proposalId === proposal.proposalId);
      if (operation !== undefined && operation.status !== 'pending') {
        const status = operation.status;
        const text = status === 'in_flight'
          ? 'I am waiting for the booking system to confirm the change.'
          : await this.replyForOperation(session, resumed, operation, proposal, now, status);
        const nextStatus = status === 'confirmed'
          ? 'resolved'
          : status === 'rejected' || status === 'failed' ? 'awaiting_customer' : 'awaiting_backend';
        if (resumed.serviceCase.status !== nextStatus) {
          await this.repositories.recoverInboundCaseStatus(resumed.serviceCase, nextStatus, now);
        }
        const claim = resolutionClaimForOperation(operation);
        return this.reply(caseId, session, message, {
          text,
          claim,
          kind: claim.kind === 'action_confirmed' ? 'readback' : 'text',
          observedOperation: operation,
          observedProposal: proposal,
          operationObservedAt: now,
        });
      }
    }

    const outcome = await this.dispatch(session, resumed, proposal, confirmation, now);
    const stored = outcome.operation === null
      ? null
      : await this.repositories.operations.findById(companyId, outcome.operation.operationId);
    const operationObservedAt = this.options.clock.now();
    const claim: ResolutionClaim = stored === null
      ? { kind: 'next_step', summary: outcome.detail }
      : resolutionClaimForOperation(stored);
    return this.reply(caseId, session, message, {
      text: outcome.detail,
      claim,
      kind: claim.kind === 'action_confirmed' ? 'readback' : 'text',
      ...(stored === null ? {} : { observedOperation: stored, observedProposal: proposal, operationObservedAt }),
    });
  }

  private async recordProposal(
    turn: AssistantTurnResult,
    serviceCase: ServiceCase,
    now: string,
    current: ActionProposal | undefined,
  ): Promise<ActionProposal | null> {
    const raw = turn.proposal;
    if (raw === null) return null;
    const parsed = raw as Record<string, unknown>;
    if (
      parsed.companyId !== this.config.companyId ||
      parsed.caseId !== serviceCase.caseId ||
      parsed.action !== ACTION ||
      parsed.workflow !== WORKFLOW
    ) {
      this.log('concierge chat: the service proposed an action outside this case; it was refused');
      return null;
    }

    const status = parsed.status;
    if (status !== 'awaiting_confirmation') {
      if (current?.proposalId !== parsed.proposalId || current?.parametersDigest !== parsed.parametersDigest) {
        return null;
      }
      if (status === 'confirmed') {
        return turn.confirmation !== null && (current?.status === 'awaiting_confirmation' || current?.status === 'confirmed')
          ? current
          : null;
      }
      if (status !== 'rejected' && status !== 'expired') return null;
    }

    const proposal = createActionProposal({
      proposalId: String(parsed.proposalId),
      caseId: serviceCase.caseId,
      companyId: this.config.companyId,
      workflow: WORKFLOW,
      action: ACTION,
      proposedBy: { kind: 'ai' },
      proposedAt: String(parsed.proposedAt ?? now),
      parameters: parsed.parameters as Record<string, unknown>,
      status,
    });
    if (proposal.parametersDigest !== parsed.parametersDigest) {
      this.log('concierge chat: the proposal digest did not match its parameters; it was refused');
      return null;
    }

    try {
      const recorded = await this.repositories.cases.recordProposal(proposal);
      return recorded.status === status ? recorded : null;
    } catch (error) {
      this.log(`concierge chat: the proposal could not be recorded: ${describe(error)}`);
      return null;
    }
  }

  private async evaluate(proposal: ActionProposal, now: string): Promise<PolicyDecision | null> {
    try {
      const decision = await this.options.policy.evaluateProposal({ proposal, now });
      return await this.repositories.cases.recordDecision(decision);
    } catch (error) {
      this.log(`concierge chat: policy evaluation failed: ${describe(error)}`);
      return null;
    }
  }

  private confirmationFor(
    turn: AssistantTurnResult,
    proposal: ActionProposal,
    actor: AuthenticatedActor,
    now: string,
  ): Confirmation | null {
    if (turn.confirmation !== null) {
      const raw = turn.confirmation as Record<string, unknown>;
      const confirmedBy = raw.confirmedBy as { actorId?: unknown } | undefined;
      if (
        raw.proposalId !== proposal.proposalId ||
        raw.parametersDigest !== proposal.parametersDigest ||
        confirmedBy?.actorId !== actor.actorId
      ) {
        return null;
      }
    }
    return {
      contractVersion: '1.0',
      confirmationId:
        turn.confirmation !== null
          ? String((turn.confirmation as Record<string, unknown>).confirmationId)
          : deterministicUuid(`confirmation:${proposal.proposalId}:${proposal.parametersDigest}`),
      proposalId: proposal.proposalId,
      parametersDigest: proposal.parametersDigest,
      confirmedBy: { actorId: actor.actorId, kind: 'customer' },
      confirmedAt:
        turn.confirmation !== null
          ? String((turn.confirmation as Record<string, unknown>).confirmedAt ?? now)
          : now,
      channel: 'web_chat',
      materialEffects:
        turn.confirmation !== null &&
        Array.isArray((turn.confirmation as Record<string, unknown>).materialEffects)
          ? ((turn.confirmation as Record<string, unknown>).materialEffects as string[])
          : this.materialEffects(proposal),
    };
  }

  private async dispatch(
    session: ChatSession,
    resumed: Resumed,
    proposal: ActionProposal,
    confirmation: Confirmation,
    now: string,
  ): Promise<ChatConfirmationResult> {
    const caseId = proposal.caseId;
    let operation: Operation;
    try {
      operation = await this.options.execution.execution.prepare({
        companyId: this.config.companyId,
        caseId,
        proposalId: proposal.proposalId,
        action: proposal.action,
        parametersDigest: confirmation.parametersDigest,
        connectorId: this.options.connector.connectorId,
        guarantees: {
          idempotentWrite: this.options.connector.guarantees.idempotentWrite,
          lookupSupported: this.options.connector.guarantees.lookupSupported,
        },
      });
    } catch (error) {
      if (!(error instanceof ExecutionConflictError || error instanceof ExecutionStateError || isConciergePersistenceError(error))) {
        throw error;
      }
      this.log(`concierge chat: the operation could not be prepared: ${describe(error)}`);
      return this.blocked('operation_refused', 'The change could not be recorded. Reload and confirm again.');
    }

    let outcome;
    try {
      outcome = await this.options.execution.execution.dispatch({
        companyId: this.config.companyId,
        operationId: operation.operationId,
        actorId: resumed.actor.actorId,
        correlationId: `chat-confirm-${operation.operationId}`,
      });
    } catch (error) {
      // A dispatch whose refusal could not be recorded is not a refusal: nothing was claimed
      // and no provider was called, so the same confirmation may be retried. The service
      // failure is reported as retryable rather than acknowledged as a terminal answer.
      if (error instanceof ExecutionUnavailableError) throw new ChatIntakeUnavailableError();
      throw error;
    }

    return this.outcomeForOperation(session, resumed, outcome, operation, proposal, now);
  }

  private async outcomeForOperation(
    session: ChatSession,
    resumed: Resumed,
    outcome: import('@teekirol/workflow-engine').DispatchOutcome,
    prepared: Operation,
    proposal: ActionProposal,
    now: string,
  ): Promise<ChatConfirmationResult> {
    const caseId = proposal.caseId;
    const operationId = 'operation' in outcome ? outcome.operation.operationId : prepared.operationId;
    const operation = await this.repositories.operations.findById(this.config.companyId, operationId);
    const current = operation ?? prepared;

    switch (outcome.kind) {
      case 'confirmed':
      case 'rejected':
      case 'failed':
      case 'unknown': {
        await this.repositories.cases.updateStatus(
          this.config.companyId,
          caseId,
          outcome.kind === 'confirmed'
            ? 'resolved'
            : outcome.kind === 'unknown'
              ? 'awaiting_backend'
              : 'awaiting_customer',
          now,
        );
        const replyText = await this.replyForOperation(session, resumed, current, proposal, now, outcome.kind);
        return {
          outcome:
            outcome.kind === 'confirmed' ? 'confirmed' : outcome.kind === 'unknown' ? 'pending' : 'blocked',
          detail: replyText,
          operation: {
            operationId: current.operationId,
            status: current.status,
            statusDetail: current.statusDetail,
            ...(current.externalReference === undefined ? {} : { externalReference: current.externalReference }),
            requiresReconciliation: current.requiresReconciliation,
          },
          blockedReason:
            outcome.kind === 'confirmed' || outcome.kind === 'unknown'
              ? null
              : { code: outcome.kind, detail: 'The booking system refused the change; nothing was charged.' },
        };
      }
      case 'blocked':
      case 're_evaluate': {
        // A repeat confirmation is refused by dispatch, but the record it was refused
        // against is the truth. A change that is already confirmed stays confirmed: the case
        // goes back to resolved and the customer is shown the reference they already have,
        // never a reopened request and never a second write.
        if (current.status === 'confirmed' && current.externalReference !== undefined) {
          await this.repositories.cases.updateStatus(this.config.companyId, caseId, 'resolved', now);
          return {
            outcome: 'confirmed',
            detail: await this.replyForOperation(session, resumed, current, proposal, now, 'confirmed'),
            operation: {
              operationId: current.operationId,
              status: current.status,
              statusDetail: current.statusDetail,
              externalReference: current.externalReference,
              requiresReconciliation: current.requiresReconciliation,
            },
            blockedReason: null,
          };
        }
        this.log(`concierge chat: dispatch stopped the claim (${outcome.kind === 'blocked' ? outcome.block.code : outcome.code})`);
        let detail: string;
        if (outcome.kind === 'blocked') {
          detail = `I have not changed the booking: ${outcome.block.detail}`;
        } else if (
          outcome.code === 'quote_changed_before_claim' ||
          outcome.code === 'quote_unreadable_before_claim'
        ) {
          // The claim was stopped inside the dispatch transaction, before the provider was
          // asked for anything. Nothing was sent, so the reply says that and offers the terms
          // that are current now instead of asking the customer to repeat the request.
          detail = await this.quoteNotSentReply(resumed, proposal, current, outcome.code);
        } else {
          detail = 'The company rules changed while you were confirming. Check the current details and confirm again.';
        }
        await this.repositories.cases.updateStatus(this.config.companyId, caseId, 'awaiting_customer', now);
        return {
          outcome: 'blocked',
          detail,
          operation: {
            operationId: current.operationId,
            status: current.status,
            statusDetail: current.statusDetail,
            ...(current.externalReference === undefined ? {} : { externalReference: current.externalReference }),
            requiresReconciliation: current.requiresReconciliation,
          },
          blockedReason: {
            code: outcome.kind === 'blocked' ? outcome.block.code : outcome.code,
            detail,
          },
        };
      }
      case 'concurrent_dispatch': {
        const settled = await this.repositories.operations.findById(this.config.companyId, operationId);
        return {
          outcome: 'pending',
          detail: 'Another confirmation for this change is already being processed. Nothing was charged twice.',
          operation:
            settled === null
              ? null
              : {
                  operationId: settled.operationId,
                  status: settled.status,
                  statusDetail: settled.statusDetail,
                  ...(settled.externalReference === undefined
                    ? {}
                    : { externalReference: settled.externalReference }),
                  requiresReconciliation: settled.requiresReconciliation,
                },
          blockedReason: null,
        };
      }
      case 'handoff_interrupted':
      case 'lease_lost': {
        await this.repositories.cases.updateStatus(this.config.companyId, caseId, 'awaiting_operator', now);
        return {
          outcome: 'pending',
          detail: 'An adviser took over this case while the change was being submitted. They will confirm what happened to the booking.',
          operation: {
            operationId: current.operationId,
            status: current.status,
            statusDetail: current.statusDetail,
            ...(current.externalReference === undefined ? {} : { externalReference: current.externalReference }),
            requiresReconciliation: current.requiresReconciliation,
          },
          blockedReason: null,
        };
      }
      case 'not_found':
        return this.blocked('operation_missing', 'The change could not be found. Reload and try again.');
    }
  }

  /**
   * Ask an operator to take the case.
   *
   * Requesting is not accepting: the handoff record stays `requested`, so automation is not
   * paused by dispatch. The case itself moves to `awaiting_operator`, which is what puts it
   * in the operator queue and stops the concierge from starting another write while someone
   * is picking it up.
   */
  private async handOff(input: Omit<RequestHandoffInput, 'companyId'>): Promise<void> {
    await this.options.handoffs.requestHandoff({ ...input, companyId: this.config.companyId });
    await this.repositories.cases.updateStatus(
      this.config.companyId,
      input.caseId,
      'awaiting_operator',
      this.options.clock.now(),
    );
  }

  // ------------------------------------------------------------------------ replies

  private materialEffects(proposal: ActionProposal): string[] {
    const parameters = proposal.parameters as Record<string, unknown>;
    const feeMinor = parameters.feeMinor;
    const currency = parameters.currency;
    const from = parameters.fromSlot as { date?: string; startTime?: string } | undefined;
    const to = parameters.toSlot as { date?: string; startTime?: string } | undefined;
    // Only an exact amount the provider quoted is explained as a fee. A missing amount is not
    // zero, and a missing currency is not this process's default: with nothing authoritative
    // to state, the customer is given the effects that do hold and no invented fee at all.
    const effects: string[] = [];
    if (typeof feeMinor === 'number' && Number.isInteger(feeMinor) && typeof currency === 'string') {
      effects.push(
        feeMinor > 0
          ? `A change fee of ${currency} ${(feeMinor / 100).toFixed(2)} applies.`
          : 'No change fee applies.',
      );
    }
    if (from?.date !== undefined && from.startTime !== undefined) {
      effects.push(`The current slot on ${from.date} at ${from.startTime} is released.`);
    }
    if (to?.date !== undefined && to.startTime !== undefined) {
      effects.push(`The booking moves to ${to.date} at ${to.startTime}.`);
    }
    return effects;
  }

  private async replyForOperation(
    session: ChatSession,
    resumed: Resumed,
    operation: Operation,
    proposal: ActionProposal,
    now: string,
    outcomeKind: 'confirmed' | 'rejected' | 'failed' | 'unknown',
  ): Promise<string> {
    const parameters = proposal.parameters as { toSlot?: { date?: string; startTime?: string } };
    const target =
      parameters.toSlot?.date === undefined
        ? 'the new time'
        : `${parameters.toSlot.date} at ${parameters.toSlot.startTime}`;

    if (outcomeKind === 'confirmed' && operation.externalReference !== undefined) {
      return `Your booking is moved to ${target}. Reference ${operation.externalReference}. ${this.materialEffects(proposal).join(' ')}`;
    }
    if (outcomeKind === 'unknown') {
      return `I sent the change to ${target} and could not confirm the result. It may have been applied, so I will not send it again; an adviser will check the booking and confirm with you.`;
    }

    // Rejected or failed: read the live options again so the customer can choose without
    // repeating the request, and say plainly that nothing was charged.
    const alternatives = await this.freshAlternatives(
      resumed,
      proposal,
      `chat-outcome-${operation.operationId}`,
    );
    if (alternatives.kind === 'read') {
      if (alternatives.offered.length > 0) {
        return `That time is no longer available, and nothing was charged. The times I can still move you to are ${alternatives.offered.join(', ')}. Tell me which one you want and I will check it again before changing anything.`;
      }
      return 'That time is no longer available and there is nothing else in the next week. Nothing was charged. I can pass this to an adviser to find another option.';
    }
    return 'The booking system refused the change and nothing was charged. I can pass this to an adviser to check the current times.';
  }

  /**
   * The times the customer can still move to, read live from the connector.
   *
   * A refusal that offers no fresh option sends the customer back to repeat the whole request,
   * so the provider-refusal reply and the not-sent reply render the same read. A read that fails
   * is reported as such rather than as "there is nothing free": the two are different facts.
   */
  private async freshAlternatives(
    resumed: Resumed,
    proposal: ActionProposal,
    correlationId: string,
  ): Promise<{ kind: 'read'; offered: readonly string[] } | { kind: 'unavailable' }> {
    const alternatives = await readBookingFacts(this.options.connector, {
      companyId: this.config.companyId,
      caseId: proposal.caseId,
      bookingId: this.bookingIdOf(resumed.serviceCase),
      ...availabilityWindow(await this.bookingDate(resumed.serviceCase)),
      correlationId,
    });
    if (alternatives.kind !== 'read') return { kind: 'unavailable' };
    return {
      kind: 'read',
      offered: alternatives.facts.availability
        .slice(0, 3)
        .map(
          (slot) =>
            `${slot.slot.date} at ${slot.slot.startTime} (${slot.currency} ${(slot.feeMinor / 100).toFixed(2)})`,
        ),
    };
  }

  /**
   * The reply for a claim the platform guard stopped before any provider request existed.
   *
   * The guard runs inside the claim transaction, so its decision commits and the claim does
   * not: the booking was never asked to change and nothing can have been charged. The operation
   * record is left exactly as it was, so a later confirmation still owns one operation and one
   * write. The reason is the gateway's own copy for the guard's code; no provider text is
   * returned.
   */
  private async quoteNotSentReply(
    resumed: Resumed,
    proposal: ActionProposal,
    operation: Operation,
    code: 'quote_changed_before_claim' | 'quote_unreadable_before_claim',
  ): Promise<string> {
    const reason =
      code === 'quote_changed_before_claim'
        ? 'The time or price you confirmed is no longer current'
        : 'I could not re-check the current times';
    const notSent = `${reason}, so I have not sent the change, and nothing was charged.`;
    const alternatives = await this.freshAlternatives(
      resumed,
      proposal,
      `chat-effect-${operation.operationId}`,
    );
    if (alternatives.kind !== 'read') {
      return `${notSent} I can pass this to an adviser to check the current times.`;
    }
    if (alternatives.offered.length === 0) {
      return `${notSent} There is nothing else free in the next week. I can pass this to an adviser to find another option.`;
    }
    return `${notSent} The times I can still move you to are ${alternatives.offered.join(', ')}. Tell me which one you want and I will check it again before changing anything.`;
  }

  /**
   * The provider's authoritative quote for exactly this proposal.
   *
   * The document comes from the read taken for this turn and is returned unchanged: its quote
   * id, current slot, both provider revisions, issue instant and expiry are the provider's, not
   * this process's. A destination the read did not quote, a quote for another booking or
   * company, a slot that moved, a fee or currency that disagrees with the proposal, a quote
   * that is no longer available and an already-expired quote all return `null` so the platform
   * gate refuses the proposal. There is no fallback and no synthesised quote.
   */
  private authoritativeQuote(
    proposal: ActionProposal,
    quotes: readonly BookingChangeQuote[],
    facts: LiveBookingFacts,
    now: string,
  ): AuthoritativeQuote | null {
    const parameters = proposal.parameters as {
      fromSlot?: { date?: unknown; startTime?: unknown };
      toSlot?: { date?: unknown; startTime?: unknown };
      feeMinor?: unknown;
      currency?: unknown;
    };
    const from = parameters.fromSlot;
    const to = parameters.toSlot;
    if (
      from === undefined ||
      to === undefined ||
      typeof from.date !== 'string' ||
      typeof from.startTime !== 'string' ||
      typeof to.date !== 'string' ||
      typeof to.startTime !== 'string' ||
      typeof parameters.feeMinor !== 'number' ||
      typeof parameters.currency !== 'string'
    ) {
      return null;
    }
    const quote = quotes.find(
      (entry) =>
        entry.toSlot.date === to.date && entry.toSlot.startTime === to.startTime,
    );
    if (quote === undefined) return null;
    return authoritativeQuoteFrom(quote, {
      companyId: proposal.companyId,
      bookingId: facts.booking.bookingId,
      serviceId: facts.booking.serviceId,
      currentSlot: facts.booking.currentSlot,
      fromSlot: { date: from.date, startTime: from.startTime },
      toSlot: { date: to.date, startTime: to.startTime },
      feeMinor: parameters.feeMinor,
      currency: parameters.currency,
      now,
    });
  }

  private async bookingDate(serviceCase: ServiceCase): Promise<string> {
    const read = await this.options.connector.read(
      { kind: 'booking', bookingId: this.bookingIdOf(serviceCase) },
      { companyId: this.config.companyId, caseId: serviceCase.caseId, correlationId: 'chat-window' },
    );
    if (read.status === 'ok' && read.data.kind === 'booking') return read.data.booking.slot.date;
    return this.options.clock.now().slice(0, 10);
  }

  private async sendAssistantMessage(
    session: ChatSession,
    message: InboundMessage,
    turn: AssistantTurnResult,
    serviceCase: ServiceCase,
    fallback: { fallbackText: string; fallbackClaim: ResolutionClaim; now: string },
  ): Promise<OutboundMessage | undefined> {
    const candidate = turn.customerMessage as
      | { companyId?: unknown; caseId?: unknown; to?: { channel?: unknown; address?: unknown }; content?: { text?: unknown } }
      | null;
    const content = candidate?.content as { text?: unknown } | undefined;
    const text = content !== undefined && typeof content.text === 'string' ? content.text : null;
    const sameCase =
      candidate !== null &&
      candidate.companyId === this.config.companyId &&
      candidate.caseId === serviceCase.caseId &&
      candidate.to?.channel === 'web_chat' &&
      candidate.to?.address === session.address;

    if (text !== null && sameCase) {
      const reply = await this.reply(serviceCase.caseId, session, message, {
        text,
        claim: claimForTurn(turn),
        kind: turn.kind === 'reply' ? 'readback' : 'text',
      });
      return reply;
    }
    this.log('concierge chat: the service reply was outside this case; a grounded fallback was sent');
    return this.reply(serviceCase.caseId, session, message, {
      text: fallback.fallbackText,
      claim: fallback.fallbackClaim,
      kind: 'text',
    });
  }

  private async reply(
    caseId: string,
    session: ChatSession,
    message: InboundMessage | null,
    input: {
      text: string;
      claim: ResolutionClaim;
      kind: 'text' | 'template' | 'readback';
      heldVerificationId?: string;
      /** The operation this turn was composed from, as it read it. */
      observedOperation?: Operation;
      observedProposal?: ActionProposal;
      operationObservedAt?: string;
      expectedNextStep?: NonNullable<OutboundProducer['expectedNextStep']>;
    },
  ): Promise<OutboundMessage | undefined> {
    const sentAt = this.options.clock.now();
    const reply = buildConciergeReply({
      companyId: this.config.companyId,
      caseId,
      to: this.address(session),
      text: input.text,
      claim: input.claim,
      createdAt: sentAt,
      kind: input.kind,
      ...(message === null ? {} : { inReplyToMessageId: message.messageId }),
    });
    // The gateway is the assistant: it declares itself, and states the operation revision
    // it read when it composed this turn. Anything else about the turn stays unknown.
    // The operation this turn states is the one its own draft claim names: a failed or
    // rejected write reports the next step instead, which cites no operation, and a claim about
    // another operation describes something this turn did not read. The author and a step the
    // turn states on its own survive either way.
    const claimed = reply.resolutionClaim;
    const claimedOperationId =
      claimed.kind === 'action_confirmed' || claimed.kind === 'pending_update'
        ? claimed.operationId
        : undefined;
    const observed =
      input.observedOperation !== undefined &&
      input.observedOperation.operationId === claimedOperationId
        ? input.observedOperation
        : undefined;
    const proposal = input.observedProposal;
    const parameters = proposal?.parameters as { toSlot?: { date?: string; startTime?: string } } | undefined;
    const target = proposal?.proposalId === observed?.proposalId &&
      proposal?.parametersDigest === observed?.parametersDigest ? parameters?.toSlot : undefined;
    const slot = target?.date !== undefined && target.startTime !== undefined
      ? { date: target.date, startTime: target.startTime } : undefined;
    const step = input.expectedNextStep ?? (input.claim.kind === 'action_confirmed' && observed?.status === 'confirmed'
      ? { actor: 'none' as const, observedAt: input.operationObservedAt ?? sentAt }
      : input.claim.kind === 'pending_update' && observed !== undefined
        ? { actor: input.claim.reason === 'awaiting_approval' ? 'operator' as const : 'automatic' as const, observedAt: input.operationObservedAt ?? sentAt }
        : undefined);
    const producer: OutboundProducer = {
      authorKind: 'automation',
      ...(observed === undefined
        ? {}
        : { observedOperation: observeOperation(observed, input.operationObservedAt ?? sentAt, slot) }),
      ...(step === undefined ? {} : { expectedNextStep: step }),
    };
    // A refused reply and its refused fallback save nothing: the customer keeps the operation
    // status they already had, and the conversation continues without a published reply. The
    // producer's claims are written with the admitted row, in the reply's own transaction.
    const saved = await this.repositories.messages.recordOutbound(reply, input.heldVerificationId, producer);
    return saved ?? undefined;
  }

  private async ensureVerification(
    session: ChatSession,
    serviceCase: ServiceCase,
    message: InboundMessage,
  ): Promise<OutboundMessage | undefined> {
    const caseId = serviceCase.caseId;
    const latest = await this.repositories.latestVerification(this.config.companyId, caseId);
    if (latest !== null && latest.verification.status === 'pending' &&
      Date.parse(latest.verification.expiresAt) >= Date.parse(this.options.clock.now())) {
      return this.reply(caseId, session, message, {
        text: 'Enter the code I sent you and I will check the live booking.',
        claim: { kind: 'next_step', summary: 'The customer still needs to enter the verification code.' },
        kind: 'text',
        heldVerificationId: latest.verification.verificationId,
        expectedNextStep: { actor: 'customer', deadline: latest.verification.expiresAt, observedAt: this.options.clock.now() },
      });
    }
    if (latest !== null && (latest.verification.status === 'locked' || latest.verification.status === 'failed')) {
      await this.handOff({
        caseId,
        requestedBy: { kind: 'automation' },
        reason: 'identity_unresolved',
        nextStep: 'Identity verification could not be completed. Verify the customer another way, then continue the booking change.',
      });
      return this.reply(caseId, session, message, {
        text: 'I could not verify you here. I have passed this to an adviser who can verify you another way.',
        claim: { kind: 'next_step', summary: 'Identity verification failed; an adviser will continue.' },
        kind: 'text',
      });
    }

    const started = await this.options.identity.startVerification({
      companyId: this.config.companyId,
      caseId,
      workflow: WORKFLOW,
      resourceType: 'booking',
      resourceId: this.bookingIdOf(serviceCase),
      actions: [ACTION],
      presentedAddress: this.address(session),
      correlationId: `chat-start-${message.messageId}`,
    });
    if (started.kind !== 'started') {
      await this.handOff({
        caseId,
        requestedBy: { kind: 'automation' },
        reason: 'identity_unresolved',
        nextStep: started.recovery,
      });
      return this.reply(caseId, session, message, {
        text: started.recovery,
        claim: { kind: 'next_step', summary: 'Verification could not start; an adviser will continue.' },
        kind: 'text',
      });
    }
    return this.reply(caseId, session, message, {
      text: `Before I show or change anything, I need to confirm it is you. I sent a code to ${started.deliveryHint}; enter it here and I will check the live booking.`,
      claim: { kind: 'next_step', summary: 'A verification code was sent.' },
      kind: 'text',
      heldVerificationId: started.verification.verificationId,
      expectedNextStep: { actor: 'customer', deadline: started.verification.expiresAt, observedAt: this.options.clock.now() },
    });
  }

  private async openCase(
    message: InboundMessage,
    session: ChatSession,
  ): Promise<ServiceCase> {
    const now = message.delivery.receivedAt;
    const caseId = randomUUID();
    const bookingId = this.config.booking.bookingId;
    const serviceCase: ServiceCase = {
      contractVersion: '1.0',
      caseId,
      companyId: this.config.companyId,
      status: 'open',
      createdAt: now,
      updatedAt: now,
      workflow: WORKFLOW,
      request: {
        summary: message.text.slice(0, 200),
        details: { bookingId },
      },
      primaryChannel: 'web_chat',
      owner: { kind: 'automation', claimVersion: 1, automationPaused: false },
      participants: [
        {
          participantId: randomUUID(),
          role: 'customer',
          channelAddress: this.address(session),
        },
      ],
      linkedChannels: [],
      verification: {
        // The case record needs a summary before a verification exists; `verifications.insert`
        // replaces it with the real verification id and status in the same step.
        verificationId: randomUUID(),
        status: 'pending',
        expiresAt: new Date(Date.parse(now) + this.config.verification.ttlSeconds * 1000).toISOString(),
      },
      decisions: [],
      pendingActions: [],
      lastConfirmedStep: {
        stepId: 'case-opened',
        step: 'request_opened',
        recordedAt: now,
      },
    };

    // This is the legacy web-chat booking path, and it says so at creation. The origin is recorded
    // in the same transaction as the case, so nothing downstream has to infer the ceiling from the
    // controller, the channel label or the current owner.
    const created = await this.repositories.cases.insert(serviceCase, {
      origin: 'legacy_web_chat',
      writerGeneration: CASE_ORIGIN_WRITER_GENERATION,
      evidence: [
        {
          kind: 'inbound_delivery',
          reference: message.messageId,
          observedAt: now,
        },
      ],
    });
    await this.options.sessions.attachCase(session.sessionId, caseId);
    return created;
  }

  private async policyBlockedReply(
    session: ChatSession,
    message: InboundMessage,
    serviceCase: ServiceCase,
    now: string,
  ): Promise<OutboundMessage | undefined> {
    await this.handOff({
      caseId: serviceCase.caseId,
      requestedBy: { kind: 'automation' },
      reason: 'policy_review',
      nextStep: 'The proposed change could not be matched to a current policy decision. Review it before any change.',
    });
    return this.reply(serviceCase.caseId, session, message, {
      text: 'I cannot make this change automatically. I have passed it to an adviser who will review it and continue with you here.',
      claim: { kind: 'next_step', summary: 'The change could not proceed under the current policy.' },
      kind: 'text',
    });
  }

  private async blockedReply(
    session: ChatSession,
    message: InboundMessage,
    serviceCase: ServiceCase,
    _now: string,
    text: string,
  ): Promise<OutboundMessage | undefined> {
    return this.reply(serviceCase.caseId, session, message, {
      text,
      claim: { kind: 'next_step', summary: text },
      kind: 'text',
    });
  }

  /**
   * A refused confirmation is a customer-facing reply, not only a response body: it is
   * recorded on the transcript so the conversation the customer is returned to says what
   * happened, that nothing was charged, and what is still available. The claim comes from
   * the stored operation, so the reply cannot claim a change the record does not hold.
   */
  private async recordRefusalReply(
    caseId: string,
    session: ChatSession,
    result: ChatConfirmationResult,
  ): Promise<void> {
    const stored =
      result.operation === null
        ? null
        : await this.repositories.operations.findById(
            this.config.companyId,
            result.operation.operationId,
          );
    await this.reply(caseId, session, null, {
      text: result.detail,
      claim:
        stored === null ? { kind: 'next_step', summary: result.detail } : resolutionClaimForOperation(stored),
      kind: 'text',
    });
  }

  private optionsFor(snapshot: CaseSnapshot): ChatOption[] {
    const proposal = snapshot.proposal;
    if (proposal?.status !== 'awaiting_confirmation' && proposal?.status !== 'proposed') return [];
    const parameters = proposal.parameters as {
      toSlot?: { date?: string; startTime?: string };
      feeMinor?: unknown;
      currency?: unknown;
    };
    if (parameters.toSlot?.date === undefined || parameters.toSlot.startTime === undefined) return [];
    // The option shows a fee only when the proposal holds the exact amount that was quoted. A
    // missing amount is not zero and a missing currency is not a default: the option is offered
    // without a price rather than with one nobody quoted.
    const fee =
      typeof parameters.feeMinor === 'number' &&
      Number.isInteger(parameters.feeMinor) &&
      parameters.feeMinor > 0 &&
      typeof parameters.currency === 'string'
        ? {
            fee: {
              amountMinor: parameters.feeMinor,
              currency: parameters.currency,
              text: `${parameters.currency} ${(parameters.feeMinor / 100).toFixed(2)}`,
            },
          }
        : {};
    return [
      {
        optionId: proposal.proposalId,
        label: `${parameters.toSlot.date} at ${parameters.toSlot.startTime}`,
        ...fee,
        slot: { date: parameters.toSlot.date, startTime: parameters.toSlot.startTime },
      },
    ];
  }

  private notAvailable(): ChatVerificationResult {
    return {
      outcome: 'not_available',
      detail: 'That request is not available in this conversation.',
      verification: null,
      attemptsUsed: 0,
      attemptsLimit: this.config.verification.attemptLimit,
      expiresAt: null,
    };
  }

  private verificationFailure(
    reason: string,
    recovery: string,
    verification: Verification | null = null,
  ): ChatVerificationResult {
    const outcome =
      reason === 'attempts_exhausted'
        ? 'locked'
        : reason === 'verification_expired' || reason === 'expired'
          ? 'expired'
          : 'failed';
    return {
      outcome,
      detail: recovery,
      verification,
      attemptsUsed: verification?.attempts.used ?? 0,
      attemptsLimit: verification?.attempts.limit ?? this.config.verification.attemptLimit,
      expiresAt: verification?.expiresAt ?? null,
    };
  }

  private blocked(code: string, detail: string): ChatConfirmationResult {
    return { outcome: 'blocked', detail, operation: null, blockedReason: { code, detail } };
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function turnFailureNeedsHandoff(error: unknown): boolean {
  if (error instanceof AssistantUnavailableError) return true;
  if (error instanceof AssistantRejectedError) return error.status >= 500;
  return true;
}

function claimForTurn(turn: AssistantTurnResult): ResolutionClaim {
  switch (turn.resolutionClaimKind) {
    case 'action_confirmed': {
      // A claim from the service is not evidence by itself; the caller compares it with the
      // operation record. When the service cannot name the operation, no claim is made.
      const message = turn.customerMessage as { resolutionClaim?: { operationId?: unknown; externalReference?: unknown } } | null;
      const operationId = message?.resolutionClaim?.operationId;
      const externalReference = message?.resolutionClaim?.externalReference;
      if (typeof operationId === 'string' && typeof externalReference === 'string') {
        return { kind: 'action_confirmed', operationId, externalReference };
      }
      return { kind: 'next_step', summary: 'The change needs to be checked before it is reported.' };
    }
    case 'pending_update': {
      const message = turn.customerMessage as { resolutionClaim?: { operationId?: unknown; reason?: unknown } } | null;
      const operationId = message?.resolutionClaim?.operationId;
      const reason = message?.resolutionClaim?.reason;
      if (typeof operationId === 'string' && (reason === 'backend_pending' || reason === 'outcome_unknown' || reason === 'awaiting_approval')) {
        return { kind: 'pending_update', operationId, reason };
      }
      return { kind: 'next_step', summary: 'The change is still being checked.' };
    }
    case 'answer_from_record': {
      const message = turn.customerMessage as {
        resolutionClaim?: { sourceRecord?: unknown; readAt?: unknown };
      } | null;
      const sourceRecord = message?.resolutionClaim?.sourceRecord;
      const readAt = message?.resolutionClaim?.readAt;
      if (typeof sourceRecord === 'string' && typeof readAt === 'string') {
        return { kind: 'answer_from_record', sourceRecord, readAt };
      }
      return { kind: 'next_step', summary: 'The answer needs to be checked against the record.' };
    }
    default:
      return {
        kind: 'next_step',
        summary: 'The request continues; nothing has been changed yet.',
      };
  }
}
