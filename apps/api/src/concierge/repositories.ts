import type { ConciergeStore, ConciergeTransactionScope, PrismaClient } from '@teekirol/db';
import {
  isConciergePersistenceError,
  toOperation,
  toPolicyDecision,
  toVerification,
} from '@teekirol/db';
import { effectiveChallengePolicy } from '@teekirol/guardrails';
import {
  ChatIntakeNotAdmittedError,
  ChatIntakeUnavailableError,
  webChatMessageId,
  type ChatSessionStore,
} from '@teekirol/integrations';
import type {
  ActionKind,
  ActionProposal,
  Approval,
  AuditEvent,
  AuditRepository,
  AuthenticatedActor,
  CaseOriginRecord,
  CaseSnapshot,
  CaseStatus,
  ChannelAddress,
  Confirmation,
  DeliveryOutcome,
  Handoff,
  InboundMessage,
  Operation,
  OutboundMessage,
  OutboundProducer,
  Permission,
  PolicyDecision,
  GuardSettingsRevision,
  ResourceType,
  ServiceCase,
  Verification,
} from '@teekirol/shared-types';
import {
  authenticatedActorSchema,
  caseSnapshotSchema,
  confirmationBindingFrom,
  verificationAuthorizes,
  verificationRevision,
} from '@teekirol/shared-types';

import { mintVerifiedActor } from '../cases/authorization.js';
import type {
  CaseAttachmentLinker,
  CaseAttachmentVerdict,
  CheckedInboundResolver,
} from '../guardrails/content-gate.js';
import { storedProducer, type TranscriptPublication } from '../guardrails/transcript-writer.js';
import type {
  CaseRepository as IdentityCaseRepository,
  ResourceDirectoryPort,
  ResourceLookup,
  VerificationRecord,
  VerificationRepository,
} from '../cases/ports.js';
import type { ConciergeConfig } from './config.js';
import type { VerificationMetadataStore } from './verification.js';

/**
 * The company-scoped repositories the concierge needs, adapted from the merged persistence
 * package onto the ports the identity, execution and operator modules publish.
 *
 * Nothing here reimplements a rule: reads and writes go through `@teekirol/db`, which owns
 * the schema, the conditional statements and the company boundary. This module exists to
 * (1) give the framework-free services a repository that opens its own transaction per
 * call, (2) map the two shapes B did not need (a scoped verification record with its
 * runtime metadata, and an execution store with dispatch leases), and (3) assemble the
 * `case-snapshot` aggregate the operator console and the chat view render.
 *
 * Two deliberate gaps are recorded in `docs/concierge-pilot.md`: PostgreSQL has no columns
 * for the verification's channel binding (kept in a local side file), and there is no
 * repository method to set a case's verification summary when a challenge is issued
 * (this adapter publishes it on insert and the store updates it when an attempt settles).
 */
/**
 * The confirmation-time authority a trusted caller presents when it records a confirmation:
 * the case, the verification the customer's actor was minted from, and the action the
 * proposal requests.
 *
 * Only the gateway passes this, and only with a confirmation it has just read. The
 * verification is re-read inside the confirmation's transaction, so the record states the
 * authority that existed at the confirmation instant instead of whatever the case, or a
 * refreshed verification, says later.
 */
export interface ConfirmationAuthority {
  readonly caseId: string;
  readonly verification: Verification;
  readonly action: ActionKind;
}

/**
 * The case repository the concierge uses: the shared `CaseRepository` contract plus the
 * optional authority the trusted caller passes with a confirmation.
 *
 * `authority` is optional, so every existing call site and every single-argument fake keeps
 * working, and a replay of a confirmation the case already holds never has to name an
 * authority at all.
 */
export interface ConciergeCaseRepository extends IdentityCaseRepository {
  recordConfirmation(
    confirmation: Confirmation,
    authority?: ConfirmationAuthority,
  ): Promise<Confirmation>;
}

export interface ConciergeRepositories {
  readonly store: ConciergeStore;
  readonly cases: ConciergeCaseRepository;
  readonly verifications: VerificationRepository;
  readonly resources: ResourceDirectoryPort;
  readonly audits: AuditRepository;
  readonly operations: {
    findById(companyId: string, operationId: string): Promise<Operation | null>;
    findByOperationKey(companyId: string, operationKey: string): Promise<Operation | null>;
    listForCase(companyId: string, caseId: string): Promise<Operation[]>;
    findRecoverable(input: {
      companyId: string;
      staleBefore: string;
      limit?: number;
    }): Promise<Operation[]>;
  };
  readonly proposals: {
    findById(companyId: string, proposalId: string): Promise<ActionProposal | null>;
    findForCase(companyId: string, caseId: string): Promise<ActionProposal[]>;
  };
  readonly approvals: {
    findForProposal(companyId: string, proposalId: string): Promise<Approval | null>;
  };
  readonly handoffs: {
    findActive(companyId: string, caseId: string): Promise<Handoff | null>;
    listForCase(companyId: string, caseId: string): Promise<Handoff[]>;
  };
  readonly messages: {
    /**
     * Append one inbound turn under a durable admission.
     *
     * The caller names only the conversation, the delivery and the arrival instant. The tenant,
     * the contract message id, the sender, the text and the case are resolved from the session
     * record and the sanitized checkpoint the intake decision wrote for exactly that
     * conversation and delivery, so no mutable case, sender or delivery envelope reaches the
     * writer. Without an admission resolver nothing is written.
     */
    recordInbound(input: InboundAdmission): Promise<DeliveryOutcome>;
    findInbound(companyId: string, messageId: string): Promise<InboundMessage | null>;
    hasReplyTo(message: InboundMessage): Promise<boolean>;
    withChatSession<T>(companyId: string, address: string, process: () => Promise<T>): Promise<T>;
    /**
     * Record the customer's confirmation and, in the same transaction, the authority the
     * confirmation transaction can prove. `action` is the action the proposal requests.
     */
    recordInboundConfirmation(
      message: InboundMessage,
      confirmation: Confirmation,
      authority: ConfirmationAuthority,
    ): Promise<void>;
    findInboundConfirmationProposalId(message: InboundMessage): Promise<string | null>;
    findInboundVerificationId(message: InboundMessage): Promise<string | null>;
    findHeldInbound(companyId: string, address: string, verificationId: string): Promise<InboundMessage | null>;
    findLegacyHeldInbound(companyId: string, caseId: string, address: string, verifiedAt: string): Promise<InboundMessage | null>;
    /**
     * Save one outbound reply. `null` means the guard refused both the reply and its fixed
     * fallback: the typed refusals are durable and nothing was published.
     *
     * `producer` is what the writing component declares about the turn: who authored it and
     * the operation revision it read. It is passed through to the reply basis the analytics
     * side record keeps, in this reply's own transaction, so a later reconciliation cannot
     * rewrite what this component observed. A caller that does not declare it leaves the turn
     * unknown.
     */
    recordOutbound(
      message: OutboundMessage,
      heldVerificationId?: string,
      producer?: OutboundProducer,
    ): Promise<OutboundMessage | null>;
    /**
     * Attach one recorded message to the case it belongs to, recording the decision that links
     * them in the same transaction.
     *
     * The message's content was admitted before the case existed, so the link names that intake
     * decision: the ledger keeps the pre-case event and the attachment that followed it, and a
     * retry appends nothing. `refused` means no admitting intake decision covers this case and
     * message, and `unavailable` means the ledger could not record the link; in neither case is
     * the message attached.
     */
    attachToCase(input: {
      readonly companyId: string;
      readonly caseId: string;
      readonly messageId: string;
      /** The intake decision that admitted the message before the case existed. */
      readonly intakeDecisionId: string;
      readonly at: string;
      /**
       * The conversation and client delivery intake resolved, from the authenticated session.
       * It is what proves a pre-message-id admission is the one for this exact delivery.
       */
      readonly delivery?: {
        readonly sessionId: string;
        readonly address: string;
        readonly clientMessageId: string;
      };
    }): Promise<CaseAttachmentVerdict>;
    listForCase(
      companyId: string,
      caseId: string,
      limit?: number,
      window?: 'earliest' | 'latest',
    ): Promise<(InboundMessage | OutboundMessage)[]>;
  };
  readCase(companyId: string, caseId: string): Promise<ServiceCase | null>;
  recoverInboundCaseStatus(serviceCase: ServiceCase, status: CaseStatus, now: string): Promise<void>;
  /** The case a conversation address is a participant of, for crash recovery before linking. */
  findCaseIdByAddress(
    companyId: string,
    channel: ChannelAddress['channel'],
    address: string,
  ): Promise<string | null>;
  /**
   * The immutable origin of one case, read in that company's transaction.
   *
   * This is the read half of the shared case-origin fence: it goes through the store's own
   * origin repository, so the row a caller branches on is the row the booking-mutation fence
   * decides on, and never a channel label, an owner or a session's own claim. A case with no
   * origin row answers `null`, which a caller must treat as unproven rather than as legacy.
   * Nothing is written and nothing is locked, so this read authorises no mutation by itself.
   */
  caseOrigin(companyId: string, caseId: string): Promise<CaseOriginRecord | null>;
  readCaseSnapshot(
    companyId: string,
    caseId: string,
    snapshotAt: string,
    messageWindow?: 'earliest' | 'latest',
  ): Promise<CaseSnapshot | null>;
  listCases(
    companyId: string,
    filter: { status?: CaseStatus; workflow?: ServiceCase['workflow']; limit?: number },
  ): Promise<ServiceCase[]>;
  latestVerification(companyId: string, caseId: string): Promise<VerificationRecord | null>;
  findVerification(companyId: string, verificationId: string): Promise<VerificationRecord | null>;
  /**
   * Whether this challenge succeeded on exactly this submission.
   *
   * The reference is derived from the company, the challenge and the opaque submission the
   * caller presents — never proof material — and compared with the one stored when the
   * challenge succeeded. An absent or unusable submission, a success recorded before the
   * reference existed and a reference naming another submission all answer false. It is a read
   * of one scoped row: nothing is written, no contract shape changes and no ledger entry is
   * appended.
   */
  hasSuccessfulProofSubmission(input: {
    readonly companyId: string;
    readonly verificationId: string;
    readonly submissionId?: string;
  }): Promise<boolean>;
  latestDecision(companyId: string, proposalId: string): Promise<PolicyDecision | null>;
}

/** One submission as the repository is allowed to see it: a conversation, a delivery, an instant. */
export interface InboundAdmission {
  /** The conversation the submission was resolved to; re-read from the session store. */
  readonly sessionId: string;
  /** The client's delivery id, unique within the conversation. */
  readonly clientMessageId: string;
  /** The server instant the submission arrived. */
  readonly receivedAt: string;
}

export interface ConciergeRepositoryOptions {
  readonly store: ConciergeStore;
  readonly chatLockClient: PrismaClient;
  readonly config: ConciergeConfig;
  readonly verificationMetadata: VerificationMetadataStore;
  /**
   * The guarded transcript writer. When present, every outbound row is decided inside the
   * same transaction that saves it, so the decision and the saved reply (and the held
   * verification link) commit together or not at all.
   */
  readonly outbound?: TranscriptPublication;
  /**
   * The append-only writer that links an admitted pre-case message to its case. It runs inside
   * the transaction that attaches the message, so the message never joins a case without the
   * decision that records it. Absent means no message is attached.
   */
  readonly attachments?: CaseAttachmentLinker;
  /**
   * The server-only read of the content admitted for one conversation and delivery.
   *
   * Absent means no inbound message is written: the repository will not append the text a
   * caller hands it. Present, `recordInbound` takes every field it stores from the conversation
   * record and this checkpoint, so a hand-built message cannot become a stored turn.
   */
  readonly checkedInbound?: CheckedInboundResolver;
  /** The conversation records an inbound submission is resolved against. */
  readonly sessions?: ChatSessionStore;
}

/**
 * A verdict raised inside the attach transaction so the transaction rolls back and the caller
 * still receives the typed outcome.
 *
 * Returning the verdict from the transaction callback would commit the case attachment beside
 * no linkage event, which is exactly the state the attachment decision exists to prevent.
 */
class AttachmentRollback extends Error {
  constructor(readonly verdict: CaseAttachmentVerdict) {
    super('the case attachment was rolled back');
    this.name = 'AttachmentRollback';
  }
}

export function currentProposalForCase(rows: readonly ActionProposal[]): ActionProposal | undefined {
  // Rows are ordered by proposal time, then ID. A replacement recorded in the same
  // millisecond can have a lower ID than the superseded proposal.
  const latest = rows.at(-1);
  if (latest === undefined || latest.status === 'awaiting_confirmation' || latest.status === 'proposed') {
    return latest;
  }
  return rows.filter((row) => row.proposedAt === latest.proposedAt && (
    row.status === 'awaiting_confirmation' || row.status === 'proposed'
  )).at(-1) ?? latest;
}

/**
 * The one stored origin a legacy web-chat booking path may work on.
 *
 * A conversation record only names a case; permission to work on it comes from the case's own
 * immutable origin, and this is the single reading of that permission shared by the application
 * gateway and by the checked inbound writer that asserts it under its own transaction. Every
 * other answer refuses, including a case with no origin row at all: an absent origin is unproven
 * history, never an implied legacy one.
 */
export function allowsLegacyBooking(origin: CaseOriginRecord | null): boolean {
  return (
    origin !== null &&
    origin.classification === 'proven' &&
    origin.origin === 'legacy_web_chat' &&
    origin.capability === 'legacy_booking'
  );
}

/** The one permission a presentation of a case needs, and the only one it may hold. */
const READ_PERMISSION: Permission = 'read';

/**
 * The one stored origin a case may be read and handed off from, as the partner API proves it.
 *
 * The check is the same one the Conversations read authority, the case bind and the handoff intake
 * make: a `conversations_v1` case whose classification is `proven` and whose capability is
 * `read_and_handoff`. A case with no origin row, an ambiguous one or one of either legacy origin is
 * not an API case, so a reader that must tell them apart branches here rather than on a channel
 * label, an owner or a session's own claim.
 */
function isProvenConversationsOrigin(origin: CaseOriginRecord | null): boolean {
  return (
    origin !== null &&
    origin.classification === 'proven' &&
    origin.origin === 'conversations_v1' &&
    origin.capability === 'read_and_handoff'
  );
}

/**
 * True when the stored verification is still the record the caller presented.
 *
 * The revision digests the whole record, so it covers status, subject, company, case and
 * scope in one comparison; the fields are compared as well so the intent stays readable and
 * a revision collision cannot pass silently.
 */
function sameVerification(stored: Verification, presented: Verification): boolean {
  return (
    verificationRevision(stored) === verificationRevision(presented) &&
    stored.status === presented.status &&
    stored.subjectActorId === presented.subjectActorId &&
    stored.companyId === presented.companyId &&
    stored.caseId === presented.caseId &&
    stored.scope.resourceType === presented.scope.resourceType &&
    stored.scope.resourceId === presented.scope.resourceId &&
    stored.scope.actions.length === presented.scope.actions.length &&
    stored.scope.actions.every((action) => presented.scope.actions.includes(action))
  );
}

/**
 * Record the authority the confirmation transaction can prove, in that transaction.
 *
 * The exact verification the presented actor was minted from is read back and compared with
 * what the caller presented. Only a record that is still the same revision, status, subject,
 * company, case and scope, and that authorises this action at the confirmation instant, is
 * recorded. Anything else leaves the proof absent — a hold for analytics — instead of
 * manufacturing it from the case's current summary, so the dispatch guard that reads this
 * record keeps behaving exactly as it does today.
 *
 * `confirmation` is the record the store returned, not the one submitted, so the binding
 * carries the stored confirmation and its original instant. An existing binding is returned
 * untouched, so a replay never replaces the verification the customer confirmed with, and
 * the normal structured form — which is not a linked inbound message — mints no hold.
 */
async function recordConfirmationAuthority(
  scope: ConciergeTransactionScope,
  companyId: string,
  confirmation: Confirmation,
  authority: ConfirmationAuthority,
): Promise<void> {
  const stored = await scope.verifications.findById(
    companyId,
    authority.verification.verificationId,
  );
  if (stored === null || !sameVerification(stored, authority.verification)) return;
  if (!verificationAuthorizes(stored, confirmation.confirmedAt, authority.action)) return;
  const prior = await scope.analytics.confirmationBindings.find({
    companyId,
    proposalId: confirmation.proposalId,
    parametersDigest: confirmation.parametersDigest,
  });
  if (prior !== null) return;
  await scope.analytics.confirmationBindings.record(
    confirmationBindingFrom({
      companyId,
      caseId: authority.caseId,
      confirmation,
      verification: stored,
      action: authority.action,
      recordedAt: confirmation.confirmedAt,
    }),
  );
}

function asCaseRepository(store: ConciergeStore): ConciergeCaseRepository {
  const open = <T>(companyId: string, work: (scope: ConciergeTransactionScope) => Promise<T>) =>
    store.transaction(companyId, work);

  const repository: ConciergeCaseRepository = {
    findById: (companyId, caseId) => open(companyId, (scope) => scope.cases.findById(companyId, caseId)),
    insert: (serviceCase, origin) =>
      open(serviceCase.companyId, (scope) => scope.cases.insert(serviceCase, origin)),
    updateStatus: (companyId, caseId, status, updatedAt) =>
      open(companyId, (scope) => scope.cases.updateStatus(companyId, caseId, status, updatedAt)),
    linkChannel: (input) => open(input.companyId, (scope) => scope.cases.linkChannel(input)),
    recordProposal: (proposal) =>
      open(proposal.companyId, (scope) => scope.cases.recordProposal(proposal)),
    async recordConfirmation(confirmation, authority) {
      // A confirmation carries no company field of its own. Resolve the case's company
      // from the proposal, then record inside that company's transaction so the store's
      // digest check and its company boundary both apply.
      const proposal = await store.prisma.actionProposalRecord.findFirst({
        where: { proposalId: confirmation.proposalId },
        select: { companyId: true, caseId: true },
      });
      if (proposal === null) {
        throw new Error(`confirmation ${confirmation.confirmationId} names a proposal that does not exist`);
      }
      return open(proposal.companyId, async (scope) => {
        // Recording the confirmation takes the case's row lock, so the authority read below
        // is serialised against a second confirmation for this case: whichever request
        // commits first is the one whose verification the binding keeps.
        const stored = await scope.cases.recordConfirmation(confirmation);
        if (authority === undefined || proposal.caseId !== authority.caseId) return stored;
        await recordConfirmationAuthority(scope, proposal.companyId, stored, authority);
        return stored;
      });
    },
    recordDecision: (decision) =>
      open(decision.companyId, (scope) => scope.cases.recordDecision(decision)),
    recordApproval: (approval) =>
      open(approval.companyId, (scope) => scope.cases.recordApproval(approval)),
    recordHandoff: (handoff) => open(handoff.companyId, (scope) => scope.cases.recordHandoff(handoff)),
    recordConfirmedStep: (input) =>
      open(input.companyId, (scope) => scope.cases.recordConfirmedStep(input)),
  };

  return repository;
}

/** The limits a published revision tightens, or `null` when the company published none. */
function challengeLimitsOf(
  active: GuardSettingsRevision | null,
): { readonly attempts?: number; readonly lifetimeSeconds?: number } | null {
  if (active === null) return null;
  return {
    ...(active.limits.challengeAttempts === undefined
      ? {}
      : { attempts: active.limits.challengeAttempts }),
    ...(active.limits.challengeLifetimeSeconds === undefined
      ? {}
      : { lifetimeSeconds: active.limits.challengeLifetimeSeconds }),
  };
}

export function createConciergeRepositories(
  options: ConciergeRepositoryOptions,
): ConciergeRepositories {
  const { store, chatLockClient, config, verificationMetadata, outbound, attachments, checkedInbound, sessions } =
    options;
  const prisma = store.prisma;

  const open = <T>(companyId: string, work: (scope: ConciergeTransactionScope) => Promise<T>) =>
    store.transaction(companyId, work);

  const cases = asCaseRepository(store);

  async function withMetadata(verification: Verification): Promise<VerificationRecord> {
    const metadata = await verificationMetadata.find(verification.companyId, verification.verificationId);
    if (metadata === null) {
      throw new Error(
        `verification ${verification.verificationId} has no conversation binding; the record cannot be used across a restart`,
      );
    }
    return {
      verification,
      channelAddress: metadata.channelAddress,
      challengeHandle: metadata.challengeHandle,
      connectorId: metadata.connectorId,
    };
  }

  async function syncCaseSummary(verification: Verification): Promise<void> {
    if (verification.caseId === undefined) return;
    await prisma.serviceCase.updateMany({
      where: { companyId: verification.companyId, caseId: verification.caseId },
      data: {
        verificationId: verification.verificationId,
        verificationStatus: verification.status,
        verificationExpiresAt: new Date(verification.expiresAt),
        updatedAt: new Date(),
      },
    });
  }

  const verifications: VerificationRepository = {
    async insert(record) {
      // A committed verification must always have the metadata needed to resume it.
      await verificationMetadata.put({
        verificationId: record.verification.verificationId,
        companyId: record.verification.companyId,
        caseId: record.verification.caseId ?? null,
        channelAddress: record.channelAddress,
        challengeHandle: record.challengeHandle,
        connectorId: record.connectorId,
      });
      const stored = await open(record.verification.companyId, (scope) =>
        scope.verifications.record(record.verification),
      );
      await syncCaseSummary(stored);
      return { ...record, verification: stored };
    },

    async find(companyId, verificationId) {
      const verification = await open(companyId, (scope) =>
        scope.verifications.findById(companyId, verificationId),
      );
      return verification === null ? null : withMetadata(verification);
    },

    /**
     * Spend and number one attempt slot, then hand the caller the identity of that slot.
     *
     * The tenant's published limits are read inside this transaction after taking the same
     * per-company lock a publication takes, so a tightening cannot commit between the read and
     * the spend. A read that fails refuses the attempt: the revision it could not see may have
     * lowered the limit, and the default is never a substitute for it.
     */
    async reserveAttempt(input) {
      return open(input.companyId, async (scope) => {
        await scope.guard.settings.fence(input.companyId);
        let policy: ReturnType<typeof effectiveChallengePolicy>;
        try {
          const active = await scope.guard.settings.readActive(input.companyId);
          policy = effectiveChallengePolicy(input.policy, challengeLimitsOf(active));
        } catch {
          return { kind: 'settings_unavailable' as const };
        }
        const stored = await scope.verifications.reserveAttempt({
          companyId: input.companyId,
          verificationId: input.verificationId,
          attemptedAt: input.attemptedAt,
          expectedAttemptsUsed: input.expectedAttemptsUsed,
          attempts: policy.attempts,
          lifetimeSeconds: policy.lifetimeSeconds,
          ...(input.submissionId === undefined ? {} : { submissionId: input.submissionId }),
        });
        switch (stored.kind) {
          case 'not_found':
            return { kind: 'not_found' as const };
          case 'attempt_conflict':
          case 'blocked':
            return { ...stored, record: await withMetadata(stored.verification) };
          case 'recorded':
            return {
              kind: 'replayed' as const,
              record: await withMetadata(stored.verification),
              reservation: stored.reservation,
              outcome: stored.outcome,
              attemptsRemaining: stored.attemptsRemaining,
            };
          case 'reserved':
            return {
              kind: 'reserved' as const,
              record: await withMetadata(stored.verification),
              reservation: stored.reservation,
            };
        }
      });
    },

    /**
     * Consume the reservation this call holds with its typed result.
     *
     * The finish takes the same per-company settings fence a reservation takes and reads the
     * revision in force inside that transaction, so a tightening published while the provider
     * was being asked (or while an ownership check was awaited) shortens the deadline the result
     * is applied against instead of being ignored. The store then re-samples its own clock under
     * its row locks: the caller's instant predates those waits, and a late match is settled as an
     * unknown result rather than granted. A match is applied even when it was the last reserved
     * slot, because the count was spent at reservation time.
     */
    async completeAttempt(input) {
      const completed = await open(input.companyId, async (scope) => {
        await scope.guard.settings.fence(input.companyId);
        const settle = (outcome: 'matched' | 'mismatched' | 'unknown', lifetimeSeconds?: number) =>
          scope.verifications.completeAttempt({
            companyId: input.companyId,
            verificationId: input.verificationId,
            reservationId: input.reservation.reservationId,
            outcome,
            completedAt: input.completedAt,
            ...(input.submissionId === undefined ? {} : { submissionId: input.submissionId }),
            ...(lifetimeSeconds === undefined ? {} : { fence: { lifetimeSeconds } }),
          });
        // Only the guarded settings read and its validation are inside this catch. The finish
        // itself must not be: catching a settlement or ledger conflict here and then settling
        // again would consume the slot a second time in the same transaction and leave a
        // mutated reservation without matching evidence. A settlement fault therefore aborts
        // this transaction, and the caller surfaces a safe retry.
        let lifetimeSeconds: number | null = null;
        try {
          const active = await scope.guard.settings.readActive(input.companyId);
          lifetimeSeconds = effectiveChallengePolicy(input.policy, challengeLimitsOf(active)).lifetimeSeconds;
        } catch {
          lifetimeSeconds = null;
        }
        if (lifetimeSeconds === null) {
          // The revision in force is unreadable, so the deadline it may have tightened is
          // unknown. The slot is still consumed as an unknown result — never left waiting and
          // never applied — and the caller is told to retry.
          return { settingsRead: false as const, result: await settle('unknown') };
        }
        return { settingsRead: true as const, result: await settle(input.outcome, lifetimeSeconds) };
      });
      const { result } = completed;
      if (result.kind === 'not_found') return { kind: 'not_found' as const };
      if (!completed.settingsRead && result.kind === 'settled') {
        return { kind: 'settings_unavailable' as const, record: await withMetadata(result.verification) };
      }
      return { ...result, record: await withMetadata(result.verification) };
    },

    async transition(input) {
      // The transition, the case summary and the reconciliation of a slot still waiting for a
      // result commit together, so a challenge cannot end in one place and leave its evidence
      // behind in another. A lock is refused while a slot this challenge gave out is waiting:
      // that slot may still answer, and reaching the reserved count alone never retires it.
      try {
        const verification = await open(input.companyId, (scope) =>
          scope.verifications.settle({
            companyId: input.companyId,
            verificationId: input.verificationId,
            expectedStatus: input.expectedStatus,
            status: input.status,
            // A terminal success or failure cannot land after the challenge expired.
            ...(input.status === 'succeeded' || input.status === 'failed'
              ? { notExpiredAfter: input.at }
              : {}),
            ...(input.status === 'succeeded' || input.status === 'failed' || input.status === 'locked'
              ? { completedAt: input.at }
              : {}),
            ...(input.failureReason === undefined ? {} : { failureReason: input.failureReason }),
            ...(input.status === 'locked' ? { requireNoPendingReservations: true } : {}),
          }),
        );
        return { kind: 'transitioned' as const, record: await withMetadata(verification) };
      } catch (error) {
        if (isConciergePersistenceError(error) && error.code === 'not_found') {
          return { kind: 'not_found' as const };
        }
        if (isConciergePersistenceError(error) && error.code === 'conflict') {
          const current = await open(input.companyId, (scope) =>
            scope.verifications.findById(input.companyId, input.verificationId),
          );
          return current === null
            ? { kind: 'not_found' as const }
            : { kind: 'status_conflict' as const, record: await withMetadata(current) };
        }
        throw error;
      }
    },

    /**
     * Record the refusal of one terminal submission before it is reported.
     *
     * The submission is named by the opaque reference the server accepted for it, so a retry
     * reads the disposition already on record and a distinct submission — even in the same tick,
     * against the same challenge — is a different request. Nothing about the offered answer, the
     * challenge handle or the provider reaches this write; the slot count it did not consume is
     * the bounded unit. A ledger fault is reported as unavailable so the caller answers
     * retryably rather than returning an unaudited refusal.
     */
    async recordTerminalSubmission(input) {
      try {
        const recorded = await open(input.companyId, (scope) =>
          scope.verifications.recordTerminalSubmission({
            companyId: input.companyId,
            verificationId: input.verificationId,
            submissionId: input.submissionId,
            reason: input.reason,
            at: input.at,
          }),
        );
        if (recorded.kind === 'not_found') return { kind: 'not_found' as const };
        return { kind: 'recorded' as const, reason: recorded.reason, replayed: recorded.replayed };
      } catch {
        return { kind: 'unavailable' as const };
      }
    },

    /**
     * Which slot this exact submission already holds, if it holds one.
     *
     * One scoped read inside the company's transaction: nothing is reserved, decided or sent, so a
     * decided challenge can answer a repeat of a submission it already accounted for without
     * appending a second disposition. It takes the same per-company settings fence a reservation
     * takes, before the store locks the challenge row and reads the slot, so the order is the one
     * every writer of this challenge already uses and a recorded answer is read from a settled
     * state rather than from under a reserve or a finish.
     */
    async attemptOutcomeForSubmission(input) {
      return open(input.companyId, async (scope) => {
        await scope.guard.settings.fence(input.companyId);
        return scope.verifications.attemptOutcomeForSubmission({
          companyId: input.companyId,
          verificationId: input.verificationId,
          submissionId: input.submissionId,
        });
      });
    },

    async listDueForExpiry(companyId, at, limit = 50) {
      // A Conversations challenge has exactly one expiry path: the issuance lifecycle's own
      // deadlined withdrawal, which settles its intent, its bounded audit and the exact turn it
      // held, and which defers while the proof path still has a counted slot or an outstanding
      // completion. This generic sweep must never retire one first, so both of that challenge's
      // markers exclude it: the proof scope written on its first proof use, and the proven
      // `conversations_v1` case origin — which covers a challenge that activated before that scope
      // row existed. Without this, the legacy clock could settle a live challenge and the slot the
      // app may still answer underneath it.
      const rows = await prisma.verificationRecord.findMany({
        where: {
          companyId,
          status: 'pending',
          expiresAt: { lte: new Date(at) },
          proofScope: null,
          NOT: { serviceCase: { is: { origin: { is: { origin: 'conversations_v1' } } } } },
        },
        orderBy: [{ expiresAt: 'asc' }, { verificationId: 'asc' }],
        take: Math.min(limit, 200),
      });
      const records: VerificationRecord[] = [];
      for (const row of rows) {
        const metadata = await verificationMetadata.find(companyId, row.verificationId);
        if (metadata === null) continue;
        records.push({ ...metadata, verification: toVerification(row) });
      }
      return records;
    },
  };

  const resources: ResourceDirectoryPort = {
    async describe(input): Promise<ResourceLookup> {
      if (input.companyId !== config.companyId) return { kind: 'not_found' };
      if (input.resourceType !== 'booking' || input.resourceId !== config.booking.bookingId) {
        return { kind: 'not_found' };
      }
      return {
        kind: 'found',
        ownership: {
          companyId: config.companyId,
          resourceType: input.resourceType,
          resourceId: input.resourceId,
          ownerActorIds: [config.booking.customerActorId],
          registeredContacts: [config.verification.deliveryAddress],
        },
      };
    },

    async subjectsForContact(input): Promise<readonly string[]> {
      if (input.companyId !== config.companyId) return [];
      const matches =
        input.channelAddress.channel === config.verification.deliveryAddress.channel &&
        input.channelAddress.address === config.verification.deliveryAddress.address;
      return matches ? [config.booking.customerActorId] : [];
    },
  };

  const audits: AuditRepository = {
    append: (event: AuditEvent) => open(event.companyId, (scope) => scope.audit.append(event)),
    listForCase: (companyId, caseId) => open(companyId, (scope) => scope.audit.listForCase(companyId, caseId)),
  };

  async function readOperations(companyId: string, where: { caseId: string } | { operationId: string } | { operationKey: string }) {
    const rows = await prisma.operation.findMany({
      where: { companyId, ...where },
      include: { attempts: true },
      orderBy: [{ requestedAt: 'asc' }],
    });
    return rows.map((row) => toOperation(row, row.attempts));
  }

  const operations: ConciergeRepositories['operations'] = {
    async findById(companyId, operationId) {
      const rows = await readOperations(companyId, { operationId });
      return rows[0] ?? null;
    },
    async findByOperationKey(companyId, operationKey) {
      const rows = await readOperations(companyId, { operationKey });
      return rows[0] ?? null;
    },
    listForCase: (companyId, caseId) => readOperations(companyId, { caseId }),
    // Filter before the page limit so permanently ineligible history cannot crowd out
    // legacy booking work. Recovery still checks the durable origin under lock.
    async findRecoverable(input) {
      const staleBefore = new Date(input.staleBefore);
      const rows = await prisma.operation.findMany({
        where: {
          companyId: input.companyId,
          serviceCase: {
            is: {
              origin: {
                is: {
                  origin: { in: ['legacy_web_chat', 'legacy_channel'] },
                  classification: 'proven',
                  capability: 'legacy_booking',
                },
              },
            },
          },
          OR: [
            { status: 'unknown' },
            { requiresReconciliation: true },
            {
              status: { in: ['pending', 'in_flight'] },
              OR: [
                { claimExpiresAt: { lte: staleBefore } },
                { status: 'pending', claimExpiresAt: null },
              ],
            },
          ],
        },
        include: { attempts: true },
        orderBy: [{ requestedAt: 'asc' }],
        take: Math.min(input.limit ?? 50, 200),
      });
      return rows.map((row) => toOperation(row, row.attempts));
    },
  };

  const proposals: ConciergeRepositories['proposals'] = {
    findById: (companyId, proposalId) =>
      open(companyId, (scope) => scope.proposals.findById(companyId, proposalId)),
    findForCase: (companyId, caseId) =>
      open(companyId, (scope) => scope.proposals.findForCase(companyId, caseId)),
  };

  const approvals: ConciergeRepositories['approvals'] = {
    findForProposal: (companyId, proposalId) =>
      open(companyId, (scope) => scope.approvals.findForProposal(companyId, proposalId)),
  };

  const handoffs: ConciergeRepositories['handoffs'] = {
    findActive: (companyId, caseId) =>
      open(companyId, (scope) => scope.handoffs.findActive(companyId, caseId)),
    listForCase: (companyId, caseId) =>
      open(companyId, (scope) => scope.handoffs.listForCase(companyId, caseId)),
  };

  const messages: ConciergeRepositories['messages'] = {
    /**
     * Append one inbound turn, only when a durable admission covers it.
     *
     * The public facade is not a writer a caller can hand text to. It resolves the conversation
     * from the session record, reads back the sanitized checkpoint the intake decision recorded
     * for exactly that conversation and delivery, and rebuilds every field it stores — tenant,
     * message id, delivery, sender, text — from those two sources. Without the admission
     * resolver, without the conversation record, or when the checkpoint names another message,
     * nothing is written at all.
     *
     * The case the message is stored against is resolved the same way, from the durable
     * conversation record this writer already reads, never from a second session source and never
     * from the caller. Because that record can name a case this path does not serve, the
     * association is asserted under the writing transaction: a stored inbound row is never left
     * naming a case whose own origin refuses the legacy booking path.
     */
    async recordInbound(input) {
      if (checkedInbound === undefined || sessions === undefined) {
        // No admission source means no admitted content: a bare write is never allowed.
        throw new ChatIntakeUnavailableError();
      }
      const session = await sessions.find(input.sessionId);
      if (
        session === null ||
        session.sessionId !== input.sessionId ||
        session.companyId !== config.companyId
      ) {
        throw new ChatIntakeNotAdmittedError();
      }
      const admitted = await checkedInbound.resumeInbound({
        companyId: session.companyId,
        sessionId: session.sessionId,
        clientMessageId: input.clientMessageId,
      });
      if (admitted.kind === 'unavailable') throw new ChatIntakeUnavailableError();
      if (admitted.kind === 'not_committed') throw new ChatIntakeNotAdmittedError();
      // The contract message id is derived from the conversation and delivery, so a record
      // written for another conversation cannot be spent here. A historical checkpoint that
      // carries no message id is compared through the same derived id.
      const messageId = webChatMessageId({
        companyId: session.companyId,
        address: session.address,
        clientMessageId: input.clientMessageId,
      });
      if (admitted.messageId !== undefined && admitted.messageId !== messageId) {
        throw new ChatIntakeNotAdmittedError();
      }
      const checked: InboundMessage = {
        contractVersion: '1.0',
        messageId,
        companyId: session.companyId,
        delivery: {
          channel: 'web_chat',
          deliveryId: input.clientMessageId,
          receivedAt: input.receivedAt,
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
      // A durable conversation can be left attached to a case this writer must not serve: the
      // session file only names the case, and the case's own origin decides whether the name may
      // be used. The association is asserted here, inside the transaction that writes the row and
      // before it writes it, from the same scoped origin read the booking fence takes. A crossed
      // or unproven case therefore stores no inbound message at all, and the refusal is the
      // bounded one this entry point already answers with, so nothing about the case leaks.
      return open(session.companyId, async (scope) => {
        if (
          session.caseId !== undefined &&
          !allowsLegacyBooking(await scope.origin.read(session.companyId, session.caseId))
        ) {
          throw new ChatIntakeNotAdmittedError();
        }
        return scope.messages.recordInbound(checked);
      });
    },
    async findInbound(companyId, messageId) {
      const message = await open(companyId, (scope) => scope.messages.findById(companyId, messageId));
      return message !== null && 'delivery' in message ? message : null;
    },
    hasReplyTo: (message) =>
      open(message.companyId, (scope) =>
        scope.messages.hasReplyTo(message.companyId, message.from.address, message.messageId),
      ),
    withChatSession(companyId, address, process) {
      // Scope the lock to the conversation so different first submissions cannot both create
      // a case. PostgreSQL releases it when this connection dies. The processing writes use
      // their own transactions so a retry can pick up any work committed before interruption.
      const key = JSON.stringify(['web-chat-intake', companyId, address]);
      return chatLockClient.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
        return process();
      }, { maxWait: 10_000, timeout: 2_147_483_647 });
    },
    async recordInboundConfirmation(message, confirmation, authority) {
      await open(message.companyId, async (scope) => {
        // Persist the link atomically with the confirmation so a retry can resume dispatch
        // for these exact parameters without asking the assistant to reinterpret the text.
        await scope.cases.recordConfirmation(confirmation);
        await scope.messages.recordConfirmationLink(message, confirmation.proposalId);
        // The verification summary on the case is mutable: this is the only moment the
        // confirmation-time authority can be recorded as it was.
        await scope.analytics.confirmationBindings.record(
          confirmationBindingFrom({
            companyId: message.companyId,
            caseId: authority.caseId,
            confirmation,
            verification: authority.verification,
            action: authority.action,
            recordedAt: confirmation.confirmedAt,
          }),
        );
      });
    },
    findInboundConfirmationProposalId: (message) =>
      open(message.companyId, (scope) => scope.messages.findConfirmationLink(message)),
    findInboundVerificationId: (message) =>
      open(message.companyId, (scope) => scope.messages.findVerificationLink(message)),
    findHeldInbound: (companyId, address, verificationId) =>
      open(companyId, (scope) => scope.messages.findHeldInbound(companyId, address, verificationId)),
    findLegacyHeldInbound: (companyId, caseId, address, verifiedAt) =>
      open(companyId, (scope) => scope.messages.findLegacyHeldInbound(companyId, caseId, address, verifiedAt)),
    recordOutbound: (message, heldVerificationId, producer) => {
      // No publication decision means no publication: a reply that no guard admitted is not
      // saved into the transcript the customer can read.
      if (outbound === undefined) return Promise.resolve(null);
      return open(message.companyId, async (scope) => {
        // The publication decision is taken inside this transaction: it can rewrite the body
        // to its sanitized form, replace a refused reply with a separately authorized fixed
        // fallback, or refuse to save anything. The verification link therefore attaches to a
        // reply that was actually admitted.
        const published = await outbound.publishWithOrigin(scope.guard, message);
        // A refused reply and its refused fallback leave the refusals committed and no row
        // written: the caller keeps the case status and the operation it already had.
        if (published.kind === 'omitted') return null;
        // What is stored about the producer is chosen from the row that was actually published,
        // beside it and inside this same transaction, so the receipt the platform wrote and the
        // caller's own claims cannot be mixed.
        const reply = await scope.messages.recordOutbound(
          published.message,
          storedProducer(published, producer),
        );
        await scope.messages.setVerificationLink(reply, heldVerificationId ?? null);
        return reply;
      });
    },
    attachToCase: async (input) => {
      if (attachments === undefined) return { kind: 'unavailable' };
      try {
        return await open(input.companyId, async (scope) => {
          // The attach and the decision that records it commit together or not at all: the
          // message becomes this case's message only beside the event that links them.
          await scope.messages.attachToCase(input.companyId, input.caseId, input.messageId);
          // Only an unassigned message can be claimed and a repeated claim is a no-op, so the
          // stored row is read back: the message must be this case's message now, and no other
          // case's. Ownership, not the update count, decides whether the linkage is recorded.
          const stored = await scope.messages.findById(input.companyId, input.messageId);
          const ownerCaseId = stored !== null && 'delivery' in stored ? stored.caseId : undefined;
          if (ownerCaseId !== input.caseId) {
            throw new AttachmentRollback({ kind: 'unavailable' });
          }
          const verdict = await attachments.linkCaseWithin(scope.guard, {
            companyId: input.companyId,
            caseId: input.caseId,
            messageId: input.messageId,
            intakeDecisionId: input.intakeDecisionId,
            at: input.at,
            ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
          });
          // A refusal or an unreadable ledger must leave the message exactly as it was. Raising
          // rolls the case attachment back with the missing event instead of committing an
          // attachment that no decision records.
          if (verdict.kind !== 'linked') throw new AttachmentRollback(verdict);
          return verdict;
        });
      } catch (error) {
        if (error instanceof AttachmentRollback) return error.verdict;
        throw error;
      }
    },
    listForCase: (companyId, caseId, limit, window) =>
      open(companyId, (scope) => scope.messages.listForCase(companyId, caseId, limit, window)),
  };

  /**
   * The most recent verification row of one case, read in that company's transaction.
   *
   * The order is the store's own — newest `startedAt` first, and the store's `verificationId` order
   * keeps two rows that started in the same instant in one sequence — and this read adds nothing to
   * it. A caller that needs the record only as evidence of what is proved stops here; a caller that
   * must resume the challenge across a restart needs `latestVerification`, which also requires the
   * legacy conversation binding.
   */
  async function latestVerificationRow(companyId: string, caseId: string): Promise<Verification | null> {
    const rows = await open(companyId, (scope) => scope.verifications.findForCase(companyId, caseId));
    const ordered = rows
      .slice()
      .sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt));
    return ordered[0] ?? null;
  }

  /**
   * The most recent verification of one case together with the metadata a resumed challenge needs.
   *
   * This is the legacy, file-backed record: `withMetadata` refuses a row whose conversation binding
   * was never stored, and the gateway and the write paths keep depending on exactly that requirement.
   * A Conversations case proved through the durable API deliberately has no such binding, so a
   * read-only projection of it takes `latestVerificationRow` instead of this and never asks for one.
   */
  async function latestVerification(companyId: string, caseId: string): Promise<VerificationRecord | null> {
    const latest = await latestVerificationRow(companyId, caseId);
    return latest === null ? null : withMetadata(latest);
  }

  /** The immutable origin of one case, read in that company's transaction and never locked. */
  function readCaseOrigin(companyId: string, caseId: string): Promise<CaseOriginRecord | null> {
    return open(companyId, (scope) => scope.origin.read(companyId, caseId));
  }

  async function latestDecision(companyId: string, proposalId: string): Promise<PolicyDecision | null> {
    const row = await prisma.policyDecisionRecord.findFirst({
      where: { companyId, proposalId },
      orderBy: [{ evaluatedAt: 'desc' }, { decisionId: 'asc' }],
    });
    if (row === null) return null;
    return toPolicyDecision(row);
  }

  /**
   * A verified customer actor whose holdings are narrowed to the one permission a presentation needs.
   *
   * `mintVerifiedActor` grants the permission every action of the record implies, and an API record may
   * name an action that implies `write`: reading a case is not authority to change its booking. Only a
   * proven Conversations origin is narrowed here, so the legacy views keep exactly the grants their own
   * records carry and this snapshot stays a read.
   */
  function readOnlyVerifiedActor(actor: AuthenticatedActor): AuthenticatedActor {
    return {
      ...actor,
      authorities: actor.authorities.map((authority) => ({ ...authority, permissions: [READ_PERMISSION] })),
    };
  }

  /**
   * The actors a snapshot of this case presents.
   *
   * `apiOrigin` says the case's own immutable origin proves it may be read and handed off through the
   * partner API; then its verified customer is presented with the read its records need and no more. A
   * legacy case keeps the grants its own records carry, exactly as before.
   */
  function actorsFor(
    serviceCase: ServiceCase,
    verification: Verification | null,
    apiOrigin: boolean,
  ): AuthenticatedActor[] {
    const actors: AuthenticatedActor[] = [];
    for (const participant of serviceCase.participants) {
      if (participant.actorId === undefined) continue;
      if (actors.some((actor) => actor.actorId === participant.actorId)) continue;
      if (
        participant.verifiedAt !== undefined &&
        participant.verificationId !== undefined &&
        verification !== null &&
        verification.verificationId === participant.verificationId
      ) {
        const verified = mintVerifiedActor({
          verification,
          authenticatedAt: participant.verifiedAt,
        });
        actors.push(apiOrigin ? readOnlyVerifiedActor(verified) : verified);
        continue;
      }
      actors.push(
        authenticatedActorSchema.parse({
          contractVersion: serviceCase.contractVersion,
          actorId: participant.actorId,
          companyId: serviceCase.companyId,
          kind: participant.role === 'operator' ? 'operator' : 'customer',
          authenticatedAt: serviceCase.createdAt,
          identityAssurance: participant.role === 'operator' ? 'operator_sso' : 'contact_evidence',
          authorities: [{ resourceType: 'case', resourceId: serviceCase.caseId, permissions: ['read'] }],
        }),
      );
    }
    if (serviceCase.owner.kind === 'operator' && serviceCase.owner.ownerId !== undefined) {
      const ownerId = serviceCase.owner.ownerId;
      if (!actors.some((actor) => actor.actorId === ownerId)) {
        actors.push(
          authenticatedActorSchema.parse({
            contractVersion: serviceCase.contractVersion,
            actorId: ownerId,
            companyId: serviceCase.companyId,
            kind: 'operator',
            authenticatedAt: serviceCase.owner.claimedAt ?? serviceCase.updatedAt,
            identityAssurance: 'operator_sso',
            authorities: [
              { resourceType: 'company', resourceId: serviceCase.companyId, permissions: ['read', 'write'] },
            ],
          }),
        );
      }
    }
    if (actors.length === 0) {
      // The contract requires at least one actor in a snapshot; a case always has a
      // customer participant, so this is a defence against a malformed row.
      actors.push(
        authenticatedActorSchema.parse({
          contractVersion: serviceCase.contractVersion,
          actorId: config.booking.customerActorId,
          companyId: serviceCase.companyId,
          kind: 'customer',
          authenticatedAt: serviceCase.createdAt,
          identityAssurance: 'contact_evidence',
          authorities: [{ resourceType: 'case', resourceId: serviceCase.caseId, permissions: ['read'] }],
        }),
      );
    }
    return actors;
  }

  /**
   * The handoff the case is waiting on: active first, then the most recent open request.
   *
   * `findActive` is the pause signal used by dispatch. This read is for display and for the
   * operator console, where a `requested` handoff is exactly what has to be picked up.
   */
  async function openHandoff(companyId: string, caseId: string): Promise<Handoff | null> {
    const active = await handoffs.findActive(companyId, caseId);
    if (active !== null) return active;
    const rows = await handoffs.listForCase(companyId, caseId);
    const open = rows
      .filter((row) => row.status === 'requested')
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))[0];
    return open ?? null;
  }

  async function readCaseSnapshot(
    companyId: string,
    caseId: string,
    snapshotAt: string,
    messageWindow: 'earliest' | 'latest' = 'earliest',
  ): Promise<CaseSnapshot | null> {
    const serviceCase = await cases.findById(companyId, caseId);
    if (serviceCase === null) return null;

    // The case's immutable origin decides which verification read this snapshot may take. A Conversations
    // case proved through the durable API has a stored verification row and deliberately no file-backed
    // conversation binding, so the legacy record a gateway must carry cannot be built for it and must not
    // be required to describe it: requiring one answered every operator read of such a case with an
    // upstream failure. The row is the same scoped, ordered read either way, and every other origin keeps
    // the legacy metadata requirement unchanged.
    const apiOrigin = isProvenConversationsOrigin(await readCaseOrigin(companyId, caseId));

    const [verification, proposalRows, operationRows, messageRows] = await Promise.all([
      apiOrigin
        ? latestVerificationRow(companyId, caseId)
        : latestVerification(companyId, caseId).then((record) => record?.verification ?? null),
      proposals.findForCase(companyId, caseId),
      operations.listForCase(companyId, caseId),
      messages.listForCase(companyId, caseId, 200, messageWindow),
    ]);

    const proposal = currentProposalForCase(proposalRows);
    const decision = proposal === undefined ? null : await latestDecision(companyId, proposal.proposalId);
    const approval = proposal === undefined ? null : await approvals.findForProposal(companyId, proposal.proposalId);
    // The console and the customer both read the case as one document, so a handoff that has
    // only been requested is part of it: an operator has to be able to see and take the case
    // before they accept it. Automated writes are still governed by `findActive`, which stays
    // limited to an accepted or in-progress handoff.
    const handoff = await openHandoff(companyId, caseId);

    return caseSnapshotSchema.parse({
      contractVersion: serviceCase.contractVersion,
      snapshotAt,
      actors: actorsFor(serviceCase, verification, apiOrigin),
      case: serviceCase,
      ...(verification === null ? {} : { verification }),
      ...(proposal === undefined ? {} : { proposal }),
      ...(decision === null ? {} : { decision }),
      ...(approval === null ? {} : { approval }),
      operations: operationRows.slice(-20),
      ...(handoff === null ? {} : { handoff }),
      messages: messageRows,
    });
  }

  return {
    store,
    cases,
    verifications,
    resources,
    audits,
    operations,
    proposals,
    approvals,
    handoffs,
    messages,
    readCase: (companyId, caseId) => cases.findById(companyId, caseId),
    async recoverInboundCaseStatus(serviceCase, status, now) {
      await prisma.serviceCase.updateMany({
        where: {
          companyId: serviceCase.companyId,
          caseId: serviceCase.caseId,
          status: { equals: serviceCase.status, notIn: ['resolved', 'closed', 'awaiting_operator'] },
          claimVersion: serviceCase.owner.claimVersion,
          ownerKind: 'automation',
          automationPaused: false,
          handoffs: { none: { status: { in: ['requested', 'accepted', 'in_progress'] } } },
        },
        data: { status, updatedAt: new Date(now) },
      });
    },
    async findCaseIdByAddress(companyId, channel, address) {
      const row = await prisma.caseParticipant.findFirst({
        where: { companyId, channel, address },
        orderBy: { participantId: 'asc' },
        select: { caseId: true },
      });
      return row?.caseId ?? null;
    },
    caseOrigin: readCaseOrigin,
    readCaseSnapshot,
    async listCases(companyId, filter) {
      return store.listCases(companyId, {
        ...(filter.status === undefined ? {} : { status: filter.status }),
        ...(filter.workflow === undefined ? {} : { workflow: filter.workflow }),
        limit: filter.limit ?? 25,
      });
    },
    latestVerification,
    findVerification: (companyId, verificationId) => verifications.find(companyId, verificationId),
    async hasSuccessfulProofSubmission(input) {
      // Nothing is read without a submission to look for: absence is not an empty match.
      const submissionId = input.submissionId;
      if (submissionId === undefined) return false;
      return open(input.companyId, (scope) =>
        scope.verifications.hasSuccessfulProofSubmission({
          companyId: input.companyId,
          verificationId: input.verificationId,
          submissionId,
        }),
      );
    },
    latestDecision,
  };
}

/** The channel address a message arrived from, for a reply on the same conversation. */
export function channelAddressOf(message: InboundMessage): ChannelAddress {
  return message.from;
}
