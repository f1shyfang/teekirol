/**
 * The concierge case store.
 *
 * `transaction(companyId, work)` is the only way to write. It opens one PostgreSQL
 * transaction, binds every repository in the scope to that company, and hands the
 * work a scope whose reads and writes see the same snapshot. Exiting the callback
 * commits; throwing rolls back, so a deduplicated delivery that is not followed by
 * an appended message leaves no trace.
 *
 * The scope implements `TransactionScope` from @teekirol/shared-types and adds the
 * repositories the concierge needs beyond that interface (`messages`,
 * `verifications`, `policies`, `approvals`, `handoffs`, `proposals`).
 */
import { randomUUID } from 'node:crypto';

import type { PrismaClient } from '@prisma/client';

import type { GuardScope } from '@teekirol/guardrails';
import type {
  AuditRepository,
  InboundDeliveryRepository,
  ServiceCase,
  TransactionScope,
  TransactionalRepository,
} from '@teekirol/shared-types';

import {
  DEFAULT_CLAIM_LEASE_MS,
  type CreateConciergeStoreOptions,
  type RepositoryContext,
} from './context.js';
import { createAnalyticsRepositories, type AnalyticsRepositories } from './analytics/scope.js';
import { createCoordinationRepositories, type CoordinationRepositories } from './coordination/scope.js';
import { companyScope } from './errors.js';
import type { CaseListFilter } from './filters.js';
import { createApprovalRepository, type ApprovalRepository } from './repositories/approvals.js';
import { createAuditRepository } from './repositories/audit.js';
import { createCaseRepository, type ConciergeCaseRepository } from './repositories/cases.js';
import {
  createConversationHttpRepository,
  type ConversationHttpRepository,
} from './repositories/conversation-http.js';
import {
  createConversationIntakeRepository,
  type ConversationIntakeRepository,
} from './repositories/conversation-intake.js';
import {
  createConversationIssuanceRepository,
  type ConversationIssuanceRepository,
} from './repositories/conversation-issuance.js';
import {
  createConversationProofRepository,
  type ConversationProofRepository,
} from './repositories/conversation-proof.js';
import {
  createConversationVisibilityRepository,
  type ConversationVisibilityRepository,
} from './repositories/conversation-visibility.js';
import { createGuardRepository } from './repositories/guardrails.js';
import { createHandoffRepository, type HandoffRepository } from './repositories/handoffs.js';
import { createDeliveryRepository, createMessageRepository, type CaseMessageRepository } from './repositories/inbound.js';
import { createOperationRepository, type ConciergeOperationRepository } from './repositories/operations.js';
import { createCaseOriginRepository, type ConciergeCaseOriginRepository } from './repositories/origin.js';
import { createOwnershipRepository } from './repositories/ownership.js';
import { createPolicyRepository, type PolicyRepository } from './repositories/policies.js';
import { createProposalRepository, type ProposalRepository } from './repositories/proposals.js';
import { createVerificationRepository, type VerificationRepository } from './repositories/verifications.js';

export interface ConciergeTransactionScope extends TransactionScope {
  readonly cases: ConciergeCaseRepository;
  readonly deliveries: InboundDeliveryRepository;
  readonly ownership: ReturnType<typeof createOwnershipRepository>;
  readonly operations: ConciergeOperationRepository;
  readonly audit: AuditRepository;
  readonly messages: CaseMessageRepository;
  readonly verifications: VerificationRepository;
  readonly policies: PolicyRepository;
  readonly approvals: ApprovalRepository;
  readonly handoffs: HandoffRepository;
  readonly proposals: ProposalRepository;
  /** The case origin and booking-capability fence for this company's transaction. */
  readonly origin: ConciergeCaseOriginRepository;
  /** Platform guard settings, decision ledger, restricted inbox/outbox and quote bindings. */
  readonly guard: GuardScope;
  /**
   * Owner-scoped conversation intake. It is the one namespace in which the guard decision, the
   * sanitized checkpoint, the exact-text witness, the receipt and the conversation's sole turn
   * commit together, so a guarded admission cannot leave a half-admitted message id behind.
   *
   * It also owns the physical side of retention: the two bounded, unlocked candidate pages a
   * maintenance pass walks (expired replay material and conversations past their retirement
   * deadline) and the two exact transitions that act on them — the disposal that releases the slot,
   * spends the receipt and deletes only that admission's own checkpoint and covered replay
   * fingerprints, and the one-way retirement stamp. Neither transition deletes a conversation, a
   * receipt, a decision, a negative tombstone, an alias or a case origin, and neither takes the
   * session advisory lock: the pass takes that itself, on the conversation's own private address.
   */
  readonly intake: ConversationIntakeRepository;
  /**
   * Challenge issuance of one admitted conversation turn: the one prepared intent per (C, M), the
   * bounded due page, the exact locked reload, the compare-and-set transitions of the
   * `prepared → contacting → active` lifecycle and the exact held-link helpers. It never contacts a
   * provider, writes a verification record or records proof.
   */
  readonly issuance: ConversationIssuanceRepository;
  /**
   * The API-only proof scope, immutable verdict, outstanding completion and queued continuation of
   * one issued conversation challenge. It resolves a challenge by the authorized `(C, H)` pair,
   * locks and completes that completion exactly once and queues its continuation once; it contacts no
   * provider, records no proof and grants no access.
   */
  readonly proof: ConversationProofRepository;
  /**
   * The persisted transcript index of one conversation: the stamp two authorized writers call in the
   * transaction that published the turn, the committed visibility watermark a first page captures, the
   * bounded seek above it and the reportable handoff of this conversation's case. It holds membership
   * and no text.
   */
  readonly visibility: ConversationVisibilityRepository;
  /**
   * The fixed-window request budget of the explicit fixture HTTP surface: one joint per-principal and
   * per-scoped-subject spend per request, decided and written under one principal row lock so no client
   * and no API process is authoritative. It resolves no conversation, holds no subject and answers a
   * missing or retired principal as a refusal.
   */
  readonly conversationHttp: ConversationHttpRepository;
  /**
   * Team of Agents coordination. The namespace is the shared `CoordinationScope`
   * contract, which the workflow-engine coordinator dispatches against.
   */
  readonly coordination: CoordinationRepositories;
  /**
   * Analytics observation of this transaction's records. It is the shared capture surface
   * plus the inventory, journal, retention and case-scoped reads the analytics paths use.
   */
  readonly analytics: AnalyticsRepositories;
}

export interface ConciergeStore extends TransactionalRepository {
  readonly prisma: PrismaClient;
  transaction<T>(companyId: string, work: (scope: ConciergeTransactionScope) => Promise<T>): Promise<T>;
  /** Read one case, company-scoped, in its own transaction. */
  readCase(companyId: string, caseId: string): Promise<ServiceCase | null>;
  /** Read cases for an operator queue; each case is assembled inside one transaction. */
  listCases(companyId: string, filter?: CaseListFilter): Promise<ServiceCase[]>;
  /** Create or rename the company row that scopes every other record. */
  ensureCompany(input: { companyId: string; name: string }): Promise<void>;
  disconnect(): Promise<void>;
}

function buildScope(context: RepositoryContext, startedAt: string): ConciergeTransactionScope {
  // The case and origin namespaces are created first: the issuance namespace locks and reads the
  // case through the same repositories every other case-scoped writer uses.
  const cases = createCaseRepository(context);
  const origin = createCaseOriginRepository(context);
  return {
    context: {
      transactionId: randomUUID(),
      companyId: context.companyId,
      startedAt,
    },
    cases,
    deliveries: createDeliveryRepository(context),
    ownership: createOwnershipRepository(context),
    operations: createOperationRepository(context),
    audit: createAuditRepository(context),
    messages: createMessageRepository(context),
    verifications: createVerificationRepository(context),
    policies: createPolicyRepository(context),
    approvals: createApprovalRepository(context),
    handoffs: createHandoffRepository(context),
    proposals: createProposalRepository(context),
    origin,
    guard: createGuardRepository(context),
    intake: createConversationIntakeRepository(context),
    issuance: createConversationIssuanceRepository(context, { cases, origin }),
    proof: createConversationProofRepository(context),
    visibility: createConversationVisibilityRepository(context),
    conversationHttp: createConversationHttpRepository(context),
    coordination: createCoordinationRepositories(context),
    analytics: createAnalyticsRepositories(context),
  };
}

const TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const;

export function createConciergeStore(options: CreateConciergeStoreOptions): ConciergeStore {
  const { prisma } = options;
  const clock = options.clock ?? (() => new Date());
  const claimLeaseMs = options.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS;

  const store: ConciergeStore = {
    prisma,

    transaction<T>(companyId: string, work: (scope: ConciergeTransactionScope) => Promise<T>): Promise<T> {
      if (typeof companyId !== 'string' || companyId.length === 0) {
        throw companyScope('a company id is required to open a transaction', { companyId });
      }
      return prisma.$transaction(async (tx) => {
        const context: RepositoryContext = { tx, companyId, clock, claimLeaseMs };
        const startedAt = clock().toISOString();
        if (Number.isNaN(Date.parse(startedAt))) {
          throw companyScope('the injected clock did not return a valid timestamp', { startedAt });
        }
        return work(buildScope(context, startedAt));
      }, TRANSACTION_OPTIONS);
    },

    async readCase(companyId: string, caseId: string): Promise<ServiceCase | null> {
      return store.transaction(companyId, (scope) => scope.cases.findById(companyId, caseId));
    },

    async listCases(companyId: string, filter: CaseListFilter = {}): Promise<ServiceCase[]> {
      return store.transaction(companyId, async (scope) => {
        const rows = await scope.cases.listIds(companyId, filter);
        const cases: ServiceCase[] = [];
        for (const caseId of rows) {
          const found = await scope.cases.findById(companyId, caseId);
          if (found !== null) cases.push(found);
        }
        return cases;
      });
    },

    async ensureCompany(input): Promise<void> {
      if (typeof input.companyId !== 'string' || input.companyId.length === 0) {
        throw companyScope('a company id is required', { companyId: input.companyId });
      }
      await prisma.company.upsert({
        where: { companyId: input.companyId },
        create: { companyId: input.companyId, name: input.name },
        update: { name: input.name },
      });
    },

    async disconnect(): Promise<void> {
      await prisma.$disconnect();
    },
  };

  return store;
}
