import type { ConciergeStore, ConciergeTransactionScope, PrismaClient } from '@teekirol/db';
import { isConciergePersistenceError, toOperation, toPolicyDecision, toVerification } from '@teekirol/db';
import type {
  ActionProposal,
  Approval,
  AuditEvent,
  AuditRepository,
  AuthenticatedActor,
  ChannelAddress,
  CaseRepository,
  CaseSnapshot,
  CaseStatus,
  Confirmation,
  DeliveryOutcome,
  Handoff,
  InboundMessage,
  Operation,
  OutboundMessage,
  PolicyDecision,
  ResourceType,
  ServiceCase,
  Verification,
} from '@teekirol/shared-types';
import { authenticatedActorSchema, caseSnapshotSchema } from '@teekirol/shared-types';

import { mintVerifiedActor } from '../cases/authorization.js';
import type { TranscriptPublication } from '../guardrails/transcript-writer.js';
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
export interface ConciergeRepositories {
  readonly store: ConciergeStore;
  readonly cases: IdentityCaseRepository;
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
    recordInbound(message: InboundMessage): Promise<DeliveryOutcome>;
    findInbound(companyId: string, messageId: string): Promise<InboundMessage | null>;
    hasReplyTo(message: InboundMessage): Promise<boolean>;
    withChatSession<T>(companyId: string, address: string, process: () => Promise<T>): Promise<T>;
    recordInboundConfirmation(message: InboundMessage, confirmation: Confirmation): Promise<void>;
    findInboundConfirmationProposalId(message: InboundMessage): Promise<string | null>;
    findInboundVerificationId(message: InboundMessage): Promise<string | null>;
    findHeldInbound(companyId: string, address: string, verificationId: string): Promise<InboundMessage | null>;
    findLegacyHeldInbound(companyId: string, caseId: string, address: string, verifiedAt: string): Promise<InboundMessage | null>;
    /**
     * Save one outbound reply. `null` means the guard refused both the reply and its fixed
     * fallback: the typed refusals are durable and nothing was published.
     */
    recordOutbound(message: OutboundMessage, heldVerificationId?: string): Promise<OutboundMessage | null>;
    /** Claim the first message of a conversation once its case exists. */
    attachToCase(companyId: string, caseId: string, messageId: string): Promise<boolean>;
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
  latestDecision(companyId: string, proposalId: string): Promise<PolicyDecision | null>;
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

function asCaseRepository(store: ConciergeStore): IdentityCaseRepository {
  const open = <T>(companyId: string, work: (scope: ConciergeTransactionScope) => Promise<T>) =>
    store.transaction(companyId, work);

  const repository: CaseRepository = {
    findById: (companyId, caseId) => open(companyId, (scope) => scope.cases.findById(companyId, caseId)),
    insert: (serviceCase) => open(serviceCase.companyId, (scope) => scope.cases.insert(serviceCase)),
    updateStatus: (companyId, caseId, status, updatedAt) =>
      open(companyId, (scope) => scope.cases.updateStatus(companyId, caseId, status, updatedAt)),
    linkChannel: (input) => open(input.companyId, (scope) => scope.cases.linkChannel(input)),
    recordProposal: (proposal) =>
      open(proposal.companyId, (scope) => scope.cases.recordProposal(proposal)),
    async recordConfirmation(confirmation: Confirmation) {
      // A confirmation carries no company field of its own. Resolve the case's company
      // from the proposal, then record inside that company's transaction so the store's
      // digest check and its company boundary both apply.
      const proposal = await store.prisma.actionProposalRecord.findFirst({
        where: { proposalId: confirmation.proposalId },
        select: { companyId: true },
      });
      if (proposal === null) {
        throw new Error(`confirmation ${confirmation.confirmationId} names a proposal that does not exist`);
      }
      return open(proposal.companyId, (scope) => scope.cases.recordConfirmation(confirmation));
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

export function createConciergeRepositories(
  options: ConciergeRepositoryOptions,
): ConciergeRepositories {
  const { store, chatLockClient, config, verificationMetadata, outbound } = options;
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

    async recordAttempt(input) {
      try {
        const stored = await open(input.companyId, (scope) =>
          scope.verifications.settle({
            companyId: input.companyId,
            verificationId: input.verificationId,
            expectedStatus: 'pending',
            expectedAttemptsUsed: input.expectedAttemptsUsed,
            status: input.nextStatus,
            attemptsUsed: input.expectedAttemptsUsed + 1,
            notExpiredAfter: input.attemptedAt,
            completedAt: input.completedAt,
            failureReason: input.failureReason,
          }),
        );
        return { kind: 'recorded', record: await withMetadata(stored) };
      } catch (error) {
        if (!isConciergePersistenceError(error)) throw error;
        if (error.code === 'not_found') return { kind: 'not_found' };
        if (error.code !== 'conflict') throw error;
        const current = await verifications.find(input.companyId, input.verificationId);
        return current === null ? { kind: 'not_found' } : { kind: 'attempt_conflict', record: current };
      }
    },

    async transition(input) {
      const result = await prisma.verificationRecord.updateMany({
        where: {
          companyId: input.companyId,
          verificationId: input.verificationId,
          status: input.expectedStatus,
          // A terminal success or failure cannot land after the challenge expired.
          ...(input.status === 'succeeded' || input.status === 'failed'
            ? { expiresAt: { gt: new Date(input.at) } }
            : {}),
        },
        data: {
          status: input.status,
          failureReason: input.failureReason ?? null,
          ...(input.status === 'succeeded' || input.status === 'failed' || input.status === 'locked'
            ? { completedAt: new Date(input.at) }
            : {}),
        },
      });
      const refreshed = await verifications.find(input.companyId, input.verificationId);
      if (refreshed === null) return { kind: 'not_found' };
      if (result.count === 0) return { kind: 'status_conflict', record: refreshed };
      await syncCaseSummary(refreshed.verification);
      return { kind: 'transitioned', record: refreshed };
    },

    async listDueForExpiry(companyId, at, limit = 50) {
      const rows = await prisma.verificationRecord.findMany({
        where: { companyId, status: 'pending', expiresAt: { lte: new Date(at) } },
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
    async findRecoverable(input) {
      const staleBefore = new Date(input.staleBefore);
      const rows = await prisma.operation.findMany({
        where: {
          companyId: input.companyId,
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
    recordInbound: (message) =>
      open(message.companyId, (scope) => scope.messages.recordInbound(message)),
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
    async recordInboundConfirmation(message, confirmation) {
      await open(message.companyId, async (scope) => {
        // Persist the link atomically with the confirmation so a retry can resume dispatch
        // for these exact parameters without asking the assistant to reinterpret the text.
        await scope.cases.recordConfirmation(confirmation);
        await scope.messages.recordConfirmationLink(message, confirmation.proposalId);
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
    recordOutbound: (message, heldVerificationId) =>
      open(message.companyId, async (scope) => {
        // The publication decision is taken inside this transaction: it can rewrite the body
        // to its sanitized form, replace a refused reply with a separately authorized fixed
        // fallback, or refuse to save anything. The verification link therefore attaches to a
        // reply that was actually admitted.
        const admitted = outbound === undefined ? message : await outbound.publish(scope.guard, message);
        // A refused reply and its refused fallback leave the refusals committed and no row
        // written: the caller keeps the case status and the operation it already had.
        if (admitted === null) return null;
        const reply = await scope.messages.recordOutbound(admitted);
        await scope.messages.setVerificationLink(reply, heldVerificationId ?? null);
        return reply;
      }),
    attachToCase: (companyId, caseId, messageId) =>
      open(companyId, (scope) => scope.messages.attachToCase(companyId, caseId, messageId)),
    listForCase: (companyId, caseId, limit, window) =>
      open(companyId, (scope) => scope.messages.listForCase(companyId, caseId, limit, window)),
  };

  async function latestVerification(companyId: string, caseId: string): Promise<VerificationRecord | null> {
    const rows = await open(companyId, (scope) => scope.verifications.findForCase(companyId, caseId));
    const ordered = rows
      .slice()
      .sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt));
    const latest = ordered[0];
    return latest === undefined ? null : withMetadata(latest);
  }

  async function latestDecision(companyId: string, proposalId: string): Promise<PolicyDecision | null> {
    const row = await prisma.policyDecisionRecord.findFirst({
      where: { companyId, proposalId },
      orderBy: [{ evaluatedAt: 'desc' }, { decisionId: 'asc' }],
    });
    if (row === null) return null;
    return toPolicyDecision(row);
  }

  function actorsFor(
    serviceCase: ServiceCase,
    verification: Verification | null,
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
        actors.push(
          mintVerifiedActor({
            verification,
            authenticatedAt: participant.verifiedAt,
          }),
        );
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

    const [verificationRecord, proposalRows, operationRows, messageRows] = await Promise.all([
      latestVerification(companyId, caseId),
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
    const verification = verificationRecord?.verification ?? null;

    return caseSnapshotSchema.parse({
      contractVersion: serviceCase.contractVersion,
      snapshotAt,
      actors: actorsFor(serviceCase, verification),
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
    latestDecision,
  };
}

/** The channel address a message arrived from, for a reply on the same conversation. */
export function channelAddressOf(message: InboundMessage): ChannelAddress {
  return message.from;
}
