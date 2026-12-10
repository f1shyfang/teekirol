/**
 * In-memory store and ports for the coordinator suites.
 *
 * The PostgreSQL suites prove the repository guarantees — the conditional claim, the fenced
 * result write, the once-only publication. These suites prove the coordinator's control flow
 * on top of them, so the store here implements only the calls the tested paths make, with the
 * same conditional semantics the repositories give them: a transition matches the status and
 * revision it was decided on, a reconciliation matches the generation and settles an eligible
 * row, and a case-scoped read answers for one case.
 *
 * Only `CoordinationScope['coordination']` is implemented; the other repositories on a real
 * transaction scope are not reached by these paths, so they are absent rather than faked.
 */
import {
  OUTREACH_MESSAGE_SUBJECT,
  OUTREACH_PLAN_TEMPLATE,
  OUTREACH_QUESTION,
  deliveryMayHoldReply,
  outreachConsentDigest,
  outreachConsentTermsSchema,
  outreachDestinationDigest,
  type ClaimOutreachDeliveryInput,
  type CoordinationAuditEvent,
  type CoordinationCaseGateState,
  type CoordinationRun,
  type CoordinationRunStatus,
  type CoordinationScope,
  type CoordinationStore,
  type CoordinationTask,
  type FencedTaskUpdateInput,
  type OutreachConsent,
  type OutreachConsentTerms,
  type OutreachDelivery,
  type OutreachDeliveryClaim,
  type OutreachDeliveryResultOutcome,
  type OutreachEvidence,
  type OutreachInboxEvent,
  type OutreachPublication,
  type RecordOutreachDeliveryResultInput,
} from '@teekirol/shared-types';

import type {
  CoordinationContentGuardPort,
  CoordinationContentVerdict,
  CoordinationPublicationContentInput,
  CoordinationReplyContentInput,
  CoordinationSendContentInput,
} from '../content-guard.js';
import type { CoordinationDeps } from '../deps.js';
import type {
  CoordinationIdSource,
  OutreachAuthorityPort,
  OutreachDirectoryPort,
  OutreachPolicyPort,
  OutreachTransportPort,
} from '../ports.js';

export const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
export const OTHER_COMPANY = '2b3c4d5e-6f70-4a8b-9c0d-1e2f3a4b5c6d';
export const CASE_ID = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
export const OTHER_CASE_ID = '7c7b6a5f-4e3d-4c2b-8a9f-8e7d6c5b4a39';
export const NOW = '2026-04-02T01:30:00.000Z';
export const PROPOSED_AT = '2026-04-02T01:10:00.000Z';
export const CONSENT_EXPIRES = '2026-05-01T01:00:00.000Z';
export const PROVIDER_ACCOUNT = 'mailbox.fixture.team';
export const DESTINATION_REF = 'dest.fixture.alpha.inbox';
export const SESSION_BINDING = `sb:${'d1'.repeat(32)}`;
export const ACTOR_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
export const VERIFICATION_ID = 'bbbbbbbb-0000-4000-8000-000000000002';

export function outreachTerms(overrides: Partial<OutreachConsentTerms> = {}): OutreachConsentTerms {
  return outreachConsentTermsSchema.parse({
    templateId: OUTREACH_PLAN_TEMPLATE.templateId,
    templateVersion: OUTREACH_PLAN_TEMPLATE.version,
    questionId: OUTREACH_QUESTION.questionId,
    questionVersion: OUTREACH_QUESTION.version,
    question: OUTREACH_QUESTION.text,
    subject: OUTREACH_MESSAGE_SUBJECT,
    channel: 'email',
    purpose: 'merchant.inquiry.step-free-entry',
    directoryId: 'fixture-directory',
    directoryVersion: '2026-04-01.1',
    merchantRef: 'merchant.step-free.alpha',
    merchantDisplayName: 'Alpha Community Hall',
    merchantPrincipalRef: 'principal.merchant.alpha',
    destinationRef: DESTINATION_REF,
    destinationDigest: outreachDestinationDigest({
      destinationRef: DESTINATION_REF,
      address: 'step-free@fixture.merchant.example',
    }),
    permittedFields: ['subject', 'question', 'reply_handle'],
    policyVersion: '2.0.0',
    expiresAt: CONSENT_EXPIRES,
    ...overrides,
  });
}

/** A case summary that passes the coordinator's open-case check. */
export function openCase(caseId: string = CASE_ID, companyId: string = COMPANY): CoordinationCaseGateState {
  return {
    companyId,
    caseId,
    status: 'open',
    ownerKind: 'automation',
    automationPaused: false,
    verificationId: VERIFICATION_ID,
    verificationStatus: 'succeeded',
    verificationExpiresAt: CONSENT_EXPIRES,
    handoffOwnsCase: false,
  };
}

export function runDocument(input: {
  readonly companyId?: string;
  readonly caseId?: string;
  readonly runId: string;
  readonly requestId?: string;
  readonly status?: CoordinationRunStatus;
  readonly grantId?: string;
  readonly createdAt?: string;
}): CoordinationRun {
  return {
    contractVersion: '1.0',
    runId: input.runId,
    companyId: input.companyId ?? COMPANY,
    caseId: input.caseId ?? CASE_ID,
    requestId: input.requestId ?? `coordination.request.${input.runId.slice(-8)}`,
    requestDigest: outreachConsentDigest(outreachTerms()),
    templateId: OUTREACH_PLAN_TEMPLATE.templateId,
    templateVersion: OUTREACH_PLAN_TEMPLATE.version,
    status: input.status ?? 'running',
    revision: 1,
    deadline: CONSENT_EXPIRES,
    createdAt: input.createdAt ?? PROPOSED_AT,
    updatedAt: input.createdAt ?? PROPOSED_AT,
    ...(input.grantId === undefined ? {} : { grantId: input.grantId }),
  };
}

export function taskDocuments(input: {
  readonly run: CoordinationRun;
  readonly outreachTaskId: string;
  readonly evidenceTaskId: string;
}): CoordinationTask[] {
  const base = {
    contractVersion: '1.0' as const,
    companyId: input.run.companyId,
    runId: input.run.runId,
    attemptCount: 0,
    leaseGeneration: 0,
    updatedAt: input.run.createdAt,
  };
  return [
    {
      ...base,
      taskId: input.outreachTaskId,
      stepKey: 'contact-merchant',
      role: 'outreach',
      capability: 'outreach.send',
      projection: 'task.outreach',
      dependsOn: [],
      state: 'ready',
      maxAttempts: 3,
    },
    {
      ...base,
      taskId: input.evidenceTaskId,
      stepKey: 'interpret-reply',
      role: 'evidence',
      capability: 'evidence.interpret',
      projection: 'task.evidence',
      dependsOn: ['contact-merchant'],
      state: 'pending',
      maxAttempts: 2,
    },
  ];
}

export function deliveryDocument(input: {
  readonly run: CoordinationRun;
  readonly intentId: string;
  readonly taskId: string;
  readonly grantId: string;
  readonly proposalId: string;
  readonly state?: OutreachDelivery['state'];
  readonly requiresReconciliation?: boolean;
  readonly acknowledgedAt?: string;
  readonly providerReceiptRef?: string;
}): OutreachDelivery {
  return {
    contractVersion: '1.0',
    intentId: input.intentId,
    companyId: input.run.companyId,
    caseId: input.run.caseId,
    runId: input.run.runId,
    taskId: input.taskId,
    grantId: input.grantId,
    proposalId: input.proposalId,
    sendKey: `outreach.send-${input.run.runId}`,
    consentDigest: outreachConsentDigest(outreachTerms()),
    directoryId: 'fixture-directory',
    directoryVersion: '2026-04-01.1',
    merchantRef: 'merchant.step-free.alpha',
    destinationRef: DESTINATION_REF,
    channel: 'email',
    questionId: OUTREACH_QUESTION.questionId,
    questionVersion: OUTREACH_QUESTION.version,
    providerAccountRef: PROVIDER_ACCOUNT,
    threadRef: 'thread.fixture.team.0001',
    replyHandleDigest: `sha256:${'c3'.repeat(32)}`,
    attempt: 1,
    maxAttempts: 3,
    state: input.state ?? 'prepared',
    leaseGeneration: 1,
    preparedAt: PROPOSED_AT,
    expiresAt: CONSENT_EXPIRES,
    ...(input.acknowledgedAt === undefined ? {} : { acknowledgedAt: input.acknowledgedAt }),
    ...(input.providerReceiptRef === undefined ? {} : { providerReceiptRef: input.providerReceiptRef }),
    requiresReconciliation: input.requiresReconciliation ?? false,
  };
}

/**
 * One provider event as intake writes it: the minimal durable record that a reply arrived.
 *
 * `attached` is what a supported, correlated, timely answer becomes once its evidence is
 * recorded, and the row keeps that state after retention clears its evidence reference.
 */
export function inboxEventDocument(input: {
  readonly intentId: string;
  readonly eventId: string;
  readonly receivedAt?: string;
  readonly state?: OutreachInboxEvent['state'];
  readonly evidenceId?: string;
}): OutreachInboxEvent {
  return {
    contractVersion: '1.0',
    companyId: COMPANY,
    providerAccountRef: PROVIDER_ACCOUNT,
    eventId: input.eventId,
    receivedAt: input.receivedAt ?? NOW,
    payloadDigest: `sha256:${'a1'.repeat(32)}`,
    replyHandleDigest: `sha256:${'c3'.repeat(32)}`,
    merchantPrincipalRef: 'principal.merchant.alpha',
    threadRef: 'thread.fixture.team.0001',
    state: input.state ?? 'attached',
    recordedAt: input.receivedAt ?? NOW,
    intentId: input.intentId,
    ...(input.evidenceId === undefined ? {} : { evidenceId: input.evidenceId }),
  };
}

/**
 * One fenced task write, with the repository's predicate: the token, the generation and a
 * lease that has not expired.
 */
function fencedTaskUpdate(
  world: World,
  companyId: string,
  input: FencedTaskUpdateInput & { readonly nextEligibleAt?: string },
  patch: {
    readonly state: CoordinationTask['state'];
    readonly claimToken: undefined;
    readonly claimExpiresAt: undefined;
    readonly claimedBy: undefined;
    readonly nextEligibleAt?: string;
    readonly attemptCount?: undefined;
  },
): { readonly kind: 'recorded'; readonly task: CoordinationTask } | { readonly kind: 'fenced'; readonly task: CoordinationTask | null } {
  const index = world.tasks.findIndex(
    (row) => row.companyId === companyId && row.taskId === input.taskId,
  );
  const current = world.tasks[index];
  if (current === undefined) return { kind: 'fenced', task: null };
  const matches =
    current.state === 'claimed' &&
    current.claimToken === input.claimToken &&
    current.leaseGeneration === input.leaseGeneration &&
    current.claimExpiresAt !== undefined &&
    Date.parse(current.claimExpiresAt) > Date.parse(input.updatedAt);
  if (!matches) return { kind: 'fenced', task: current };
  const updated: CoordinationTask = {
    ...current,
    state: patch.state,
    claimToken: undefined,
    claimExpiresAt: undefined,
    claimedBy: undefined,
    nextEligibleAt: patch.nextEligibleAt,
    updatedAt: input.updatedAt,
  };
  (world.tasks as CoordinationTask[])[index] = updated;
  return { kind: 'recorded', task: updated };
}

export interface World {
  readonly cases: CoordinationCaseGateState[];
  readonly consents: OutreachConsent[];
  readonly runs: CoordinationRun[];
  readonly tasks: CoordinationTask[];
  readonly deliveries: OutreachDelivery[];
  readonly evidence: OutreachEvidence[];
  readonly inbox: OutreachInboxEvent[];
  readonly publications: OutreachPublication[];
  readonly audits: CoordinationAuditEvent[];
  readonly lookups: string[];
}

export function emptyWorld(caseState: CoordinationCaseGateState = openCase()): World {
  return {
    cases: [caseState],
    consents: [],
    runs: [],
    tasks: [],
    deliveries: [],
    evidence: [],
    inbox: [],
    publications: [],
    audits: [],
    lookups: [],
  };
}

/** Deterministic ids, so a test can assert that an operation minted nothing. */
export class SequentialIds implements CoordinationIdSource {
  private next = 0;

  uuid(): string {
    this.next += 1;
    const tail = this.next.toString(16).padStart(12, '0');
    return `00000000-0000-4000-8000-${tail}`;
  }

  get count(): number {
    return this.next;
  }
}

export class FixedClock {
  constructor(private instant: string = NOW) {}

  now(): string {
    return this.instant;
  }

  set(instant: string): void {
    this.instant = instant;
  }
}

/**
 * The store the coordinator reads and writes through.
 *
 * `reconcile` reproduces the repository's decision exactly: an identical accepted receipt is
 * already recorded, an eligible generation is settled, anything else is fenced. The case lock
 * is a no-op here because there is no concurrency in these tests; it still answers with the
 * case state, so a missing case behaves as it does in PostgreSQL.
 */
export class FakeCoordinationStore implements CoordinationStore {
  readonly world: World;
  private readonly ids: CoordinationIdSource;

  constructor(world: World, ids: CoordinationIdSource) {
    this.world = world;
    this.ids = ids;
  }

  async transaction<T>(companyId: string, work: (scope: CoordinationScope) => Promise<T>): Promise<T> {
    return work(this.scope(companyId));
  }

  private scope(companyId: string): CoordinationScope {
    const world = this.world;
    const ids = this.ids;
    // A read copies what it read, the way a query returns a row rather than the table: a caller
    // that re-reads the case later must see a change, not the same object it is holding.
    const caseState = (caseId: string): CoordinationCaseGateState | null => {
      const row = world.cases.find((entry) => entry.companyId === companyId && entry.caseId === caseId);
      return row === undefined ? null : { ...row };
    };
    /**
     * Open a run's evidence step, as the repository does in the transaction that accepts the
     * answer: only a step nobody started, only while the run has not decided its outcome — a run
     * in review included, where opening it is inert — and never for an answer past its expiry.
     */
    const wakeEvidenceStep = (runId: string, taskId: string, expiresAt: string, at: string): void => {
      const run = world.runs.find((row) => row.companyId === companyId && row.runId === runId);
      const step = world.tasks.find(
        (row) => row.companyId === companyId && row.runId === runId && row.taskId === taskId,
      );
      if (run === undefined || step === undefined || step.state !== 'pending') return;
      if (run.status !== 'running' && run.status !== 'waiting' && run.status !== 'needs_review') return;
      if (Date.parse(expiresAt) <= Date.parse(at)) return;
      const position = (world.tasks as CoordinationTask[]).indexOf(step);
      (world.tasks as CoordinationTask[])[position] = { ...step, state: 'ready' };
    };
    const outstanding = (caseId: string): OutreachDelivery[] =>
      world.deliveries.filter(
        (row) =>
          row.companyId === companyId &&
          row.caseId === caseId &&
          row.acknowledgedAt === undefined &&
          (row.state === 'in_flight' ||
            row.state === 'unknown' ||
            row.state === 'review' ||
            row.requiresReconciliation),
      );

    const coordination = {
      cases: {
        gateState: async (callCompanyId: string, caseId: string) =>
          callCompanyId === companyId ? caseState(caseId) : null,
        lock: async (callCompanyId: string, caseId: string) =>
          callCompanyId === companyId ? caseState(caseId) : null,
      },
      runs: {
        findById: async (callCompanyId: string, runId: string) =>
          callCompanyId === companyId
            ? (world.runs.find((row) => row.companyId === companyId && row.runId === runId) ?? null)
            : null,
        findByRequest: async (callCompanyId: string, caseId: string, requestId: string) =>
          world.runs.find(
            (row) => row.companyId === companyId && row.caseId === caseId && row.requestId === requestId,
          ) ?? null,
        findByGrant: async (callCompanyId: string, grantId: string) =>
          world.runs.find((row) => row.companyId === companyId && row.grantId === grantId) ?? null,
        findLatestForCase: async (callCompanyId: string, caseId: string) =>
          [...world.runs]
            .filter((row) => row.companyId === companyId && row.caseId === caseId)
            .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0] ?? null,
        transition: async (input: {
          readonly companyId: string;
          readonly runId: string;
          readonly expectedStatus: readonly CoordinationRunStatus[];
          readonly expectedRevision: number;
          readonly status: CoordinationRunStatus;
          readonly updatedAt: string;
          readonly grantId?: string;
          readonly publicationId?: string;
        }) => {
          const index = world.runs.findIndex(
            (row) => row.companyId === companyId && row.runId === input.runId,
          );
          const current = world.runs[index];
          if (current === undefined) return { kind: 'stale' as const, run: null };
          if (current.revision !== input.expectedRevision || !input.expectedStatus.includes(current.status)) {
            return { kind: 'stale' as const, run: current };
          }
          const updated: CoordinationRun = {
            ...current,
            status: input.status,
            revision: current.revision + 1,
            updatedAt: input.updatedAt,
            ...(input.grantId === undefined ? {} : { grantId: input.grantId }),
            ...(input.publicationId === undefined ? {} : { publicationId: input.publicationId }),
          };
          (world.runs as CoordinationRun[])[index] = updated;
          return { kind: 'updated' as const, run: updated };
        },
        listOverdue: async (callCompanyId: string, now: string) =>
          world.runs.filter(
            (row) =>
              row.companyId === companyId &&
              (row.status === 'running' || row.status === 'waiting') &&
              row.deadline <= now,
          ),
      },
      tasks: {
        findById: async (callCompanyId: string, taskId: string) =>
          world.tasks.find((row) => row.companyId === companyId && row.taskId === taskId) ?? null,
        listForRun: async (callCompanyId: string, runId: string) =>
          world.tasks.filter((row) => row.companyId === companyId && row.runId === runId),
        failRecovered: async (input: {
          readonly companyId: string;
          readonly runId: string;
          readonly stepKey: string;
          readonly updatedAt: string;
        }): Promise<
          | { readonly kind: 'recorded'; readonly task: CoordinationTask }
          | { readonly kind: 'fenced'; readonly task: CoordinationTask | null }
        > => {
          const index = world.tasks.findIndex(
            (row) =>
              row.companyId === companyId &&
              row.runId === input.runId &&
              row.stepKey === input.stepKey &&
              row.role === 'outreach' &&
              (row.state === 'ready' || row.state === 'claimed'),
          );
          if (index < 0) {
            const existing =
              world.tasks.find(
                (row) =>
                  row.companyId === companyId && row.runId === input.runId && row.stepKey === input.stepKey,
              ) ?? null;
            return { kind: 'fenced', task: existing };
          }
          const failed: CoordinationTask = {
            ...world.tasks[index]!,
            state: 'failed',
            claimToken: undefined,
            claimExpiresAt: undefined,
            claimedBy: undefined,
            nextEligibleAt: undefined,
            updatedAt: input.updatedAt,
          };
          (world.tasks as CoordinationTask[])[index] = failed;
          return { kind: 'recorded', task: failed };
        },
        completeRecovered: async (input: {
          readonly companyId: string;
          readonly runId: string;
          readonly stepKey: string;
          readonly updatedAt: string;
        }): Promise<
          | { readonly kind: 'recorded'; readonly task: CoordinationTask }
          | { readonly kind: 'fenced'; readonly task: CoordinationTask | null }
        > => {
          const index = world.tasks.findIndex(
            (row) =>
              row.companyId === companyId &&
              row.runId === input.runId &&
              row.stepKey === input.stepKey &&
              row.role === 'outreach' &&
              (row.state === 'ready' || row.state === 'claimed' || row.state === 'failed'),
          );
          if (index < 0) {
            const existing =
              world.tasks.find(
                (row) =>
                  row.companyId === companyId && row.runId === input.runId && row.stepKey === input.stepKey,
              ) ?? null;
            return { kind: 'fenced', task: existing };
          }
          const completed: CoordinationTask = {
            ...world.tasks[index]!,
            state: 'completed',
            claimToken: undefined,
            claimExpiresAt: undefined,
            claimedBy: undefined,
            nextEligibleAt: undefined,
            updatedAt: input.updatedAt,
          };
          (world.tasks as CoordinationTask[])[index] = completed;
          return { kind: 'recorded', task: completed };
        },
        claim: async (input: {
          readonly companyId: string;
          readonly runId: string;
          readonly stepKey: string;
          readonly claimedBy: string;
          readonly claimedAt: string;
          readonly leaseMs: number;
        }) => {
          const run = world.runs.find((row) => row.companyId === companyId && row.runId === input.runId);
          if (run === undefined) return { kind: 'not_found' as const };
          const siblings = world.tasks.filter(
            (row) => row.companyId === companyId && row.runId === input.runId,
          );
          const task = siblings.find((row) => row.stepKey === input.stepKey);
          if (task === undefined) return { kind: 'not_found' as const };
          const leaseFree =
            task.state === 'ready' ||
            (task.state === 'claimed' &&
              task.claimExpiresAt !== undefined &&
              Date.parse(task.claimExpiresAt) <= Date.parse(input.claimedAt));
          const dependenciesComplete = task.dependsOn.every(
            (key) => siblings.find((row) => row.stepKey === key)?.state === 'completed',
          );
          const eligible =
            leaseFree &&
            (run.status === 'running' || run.status === 'waiting') &&
            Date.parse(run.deadline) > Date.parse(input.claimedAt) &&
            task.attemptCount < task.maxAttempts &&
            (task.nextEligibleAt === undefined ||
              Date.parse(task.nextEligibleAt) <= Date.parse(input.claimedAt)) &&
            dependenciesComplete;
          if (!eligible) {
            return task.state === 'claimed' && !leaseFree
              ? { kind: 'already_claimed' as const, task }
              : task.attemptCount >= task.maxAttempts
                ? { kind: 'exhausted' as const, task }
                : { kind: 'not_ready' as const, task };
          }
          const claimToken = ids.uuid();
          const claimExpiresAt = new Date(Date.parse(input.claimedAt) + input.leaseMs).toISOString();
          const claimed: CoordinationTask = {
            ...task,
            state: 'claimed',
            claimToken,
            claimExpiresAt,
            claimedBy: input.claimedBy,
            attemptCount: task.attemptCount + 1,
            leaseGeneration: task.leaseGeneration + 1,
            updatedAt: input.claimedAt,
          };
          (world.tasks as CoordinationTask[])[world.tasks.indexOf(task)] = claimed;
          return { kind: 'claimed' as const, task: claimed, claimToken, claimExpiresAt };
        },
        complete: async (input: FencedTaskUpdateInput) =>
          fencedTaskUpdate(world, companyId, input, {
            state: 'completed',
            claimToken: undefined,
            claimExpiresAt: undefined,
            claimedBy: undefined,
            nextEligibleAt: undefined,
          }),
        fail: async (input: FencedTaskUpdateInput & { readonly nextEligibleAt?: string }) =>
          fencedTaskUpdate(world, companyId, input, {
            state: input.nextEligibleAt === undefined ? 'failed' : 'ready',
            claimToken: undefined,
            claimExpiresAt: undefined,
            claimedBy: undefined,
            nextEligibleAt: input.nextEligibleAt,
          }),
        release: async (input: FencedTaskUpdateInput) =>
          fencedTaskUpdate(world, companyId, input, {
            state: 'ready',
            claimToken: undefined,
            claimExpiresAt: undefined,
            claimedBy: undefined,
            attemptCount: undefined,
          }),
        listDue: async () => [],
      },
      consents: {
        findByProposal: async (callCompanyId: string, proposalId: string) =>
          world.consents.find((row) => row.companyId === companyId && row.proposalId === proposalId) ?? null,
        findById: async (callCompanyId: string, grantId: string) =>
          world.consents.find((row) => row.companyId === companyId && row.grantId === grantId) ?? null,
        findByRequest: async (callCompanyId: string, caseId: string, requestId: string) =>
          world.consents.find(
            (row) => row.companyId === companyId && row.caseId === caseId && row.requestId === requestId,
          ) ?? null,
        findForCase: async (callCompanyId: string, caseId: string) =>
          [...world.consents]
            .filter((row) => row.companyId === companyId && row.caseId === caseId)
            .sort((left, right) => right.proposedAt.localeCompare(left.proposedAt))[0] ?? null,
        expire: async (input: { readonly companyId: string; readonly now: string }) => {
          let changed = 0;
          for (const [index, row] of world.consents.entries()) {
            if (row.companyId !== companyId) continue;
            if (row.status !== 'proposed' && row.status !== 'active') continue;
            if (Date.parse(row.terms.expiresAt) > Date.parse(input.now)) continue;
            (world.consents as OutreachConsent[])[index] = { ...row, status: 'expired' };
            changed += 1;
          }
          return changed;
        },
        recordProposal: async (input: {
          readonly companyId: string;
          readonly caseId: string;
          readonly proposalId: string;
          readonly requestId: string;
          readonly terms: OutreachConsentTerms;
          readonly consentDigest: string;
          readonly proposedAt: string;
        }): Promise<OutreachConsent> => {
          const consent: OutreachConsent = {
            contractVersion: '1.0',
            grantId: ids.uuid(),
            proposalId: input.proposalId,
            companyId: input.companyId,
            caseId: input.caseId,
            requestId: input.requestId,
            terms: input.terms,
            consentDigest: input.consentDigest,
            proposedAt: input.proposedAt,
            status: 'proposed',
          };
          (world.consents as OutreachConsent[]).push(consent);
          return consent;
        },
      },
      deliveries: {
        prepare: async (intent: OutreachDelivery) => {
          const existing = world.deliveries.find(
            (row) => row.companyId === companyId && row.runId === intent.runId,
          );
          if (existing !== undefined) return existing;
          (world.deliveries as OutreachDelivery[]).push(intent);
          return intent;
        },
        claim: async (input: ClaimOutreachDeliveryInput): Promise<OutreachDeliveryClaim> => {
          const index = world.deliveries.findIndex(
            (row) => row.companyId === companyId && row.intentId === input.intentId,
          );
          const current = world.deliveries[index];
          if (current === undefined) return { kind: 'not_found' as const };
          if (current.state === 'accepted') return { kind: 'already_sent' as const, intent: current };
          if (current.requiresReconciliation || current.state === 'unknown' || current.state === 'review') {
            return { kind: 'requires_reconciliation' as const, intent: current };
          }
          // A refusal the provider recorded is settled: the key can never leave, so it is never
          // claimed again however much of the attempt budget is left.
          if (current.state === 'failed' && current.providerReceiptRef !== undefined) {
            return {
              kind: 'blocked' as const,
              reason: 'rejected_by_provider' as const,
              detail: 'the provider recorded a refusal for this send key',
            };
          }
          const claimedAt = Date.parse(input.claimedAt);
          const eligible =
            (current.state === 'prepared' || current.state === 'failed') &&
            current.consentDigest === input.consentDigest &&
            Date.parse(current.expiresAt) > claimedAt &&
            (current.notBefore === undefined || Date.parse(current.notBefore) <= claimedAt) &&
            (current.claimExpiresAt === undefined || Date.parse(current.claimExpiresAt) <= claimedAt) &&
            (current.state === 'prepared' ? current.attempt : current.attempt + 1) <= current.maxAttempts;
          if (!eligible) {
            return {
              kind: 'blocked' as const,
              reason: 'attempts_exhausted' as const,
              detail: 'the claim predicate did not match',
            };
          }
          const claimToken = ids.uuid();
          const claimExpiresAt = new Date(claimedAt + input.leaseMs).toISOString();
          const claimed: OutreachDelivery = {
            ...current,
            state: 'in_flight',
            claimToken,
            claimExpiresAt,
            claimedBy: input.claimedBy,
            leaseGeneration: current.leaseGeneration + 1,
            attempt: current.state === 'prepared' ? current.attempt : current.attempt + 1,
            lastAttemptAt: input.claimedAt,
          };
          (world.deliveries as OutreachDelivery[])[index] = claimed;
          return { kind: 'claimed' as const, intent: claimed, claimToken, claimExpiresAt };
        },
        recordResult: async (
          input: RecordOutreachDeliveryResultInput,
        ): Promise<OutreachDeliveryResultOutcome> => {
          const index = world.deliveries.findIndex(
            (row) => row.companyId === companyId && row.intentId === input.intentId,
          );
          const current = world.deliveries[index];
          if (current === undefined) return { kind: 'fenced', intent: null };
          const matches =
            current.state === 'in_flight' &&
            current.claimToken === input.claimToken &&
            current.leaseGeneration === input.leaseGeneration &&
            current.claimExpiresAt !== undefined &&
            Date.parse(current.claimExpiresAt) > Date.parse(input.recordedAt);
          if (!matches) return { kind: 'fenced', intent: current };
          const recorded: OutreachDelivery = {
            ...current,
            state: input.state,
            claimToken: undefined,
            claimExpiresAt: undefined,
            claimedBy: undefined,
            requiresReconciliation: input.requiresReconciliation,
            lastAttemptAt: input.recordedAt,
            notBefore: input.nextAttemptAt,
            ...(input.state === 'accepted' ? { acknowledgedAt: input.recordedAt } : {}),
            ...(input.providerReceiptRef === undefined ? {} : { providerReceiptRef: input.providerReceiptRef }),
          };
          (world.deliveries as OutreachDelivery[])[index] = recorded;
          return { kind: 'recorded' as const, intent: recorded };
        },
        findById: async (callCompanyId: string, intentId: string) =>
          world.deliveries.find((row) => row.companyId === companyId && row.intentId === intentId) ?? null,
        findByReplyHandleDigest: async (callCompanyId: string, replyHandleDigest: string) =>
          world.deliveries.find(
            (row) => row.companyId === companyId && row.replyHandleDigest === replyHandleDigest,
          ) ?? null,
        markReview: async (input: {
          readonly companyId: string;
          readonly intentId: string;
          readonly recordedAt: string;
          readonly reason: string;
        }) => {
          const index = world.deliveries.findIndex(
            (row) => row.companyId === companyId && row.intentId === input.intentId,
          );
          const current = world.deliveries[index];
          if (current === undefined) throw new TypeError('the send intent does not exist in this company');
          const marked: OutreachDelivery = {
            ...current,
            state: 'review',
            requiresReconciliation: true,
            claimToken: undefined,
            claimExpiresAt: undefined,
          };
          (world.deliveries as OutreachDelivery[])[index] = marked;
          return marked;
        },
        findForRun: async (callCompanyId: string, runId: string) =>
          world.deliveries.find((row) => row.companyId === companyId && row.runId === runId) ?? null,
        listUnresolved: async (callCompanyId: string, now: string, limit = 25) => {
          if (callCompanyId !== companyId) return [];
          const instant = Date.parse(now);
          const outstanding = world.deliveries.filter((row) => {
            if (row.companyId !== companyId) return false;
            if (row.acknowledgedAt !== undefined) return false;
            if (row.state === 'unknown' || row.state === 'review') return true;
            if (row.state === 'failed' && row.requiresReconciliation) {
              return row.notBefore === undefined || Date.parse(row.notBefore) <= instant;
            }
            if (row.state === 'in_flight') {
              return row.claimExpiresAt !== undefined && Date.parse(row.claimExpiresAt) <= instant;
            }
            return false;
          });
          // The sweep's own cursor, falling back to the send's attempt time and then to when the
          // intent was prepared, with the intent id breaking every tie: two sweeps read the same
          // rows in the same order, and a row nobody has asked about is ordered by the age of its
          // send rather than in front of every row that was tried.
          const key = (row: OutreachDelivery): [number, string] => [
            Date.parse(row.reconciliationAttemptedAt ?? row.lastAttemptAt ?? row.preparedAt),
            row.intentId,
          ];
          return [...outstanding]
            .sort((left, right) => {
              const [leftAt, leftId] = key(left);
              const [rightAt, rightId] = key(right);
              return leftAt - rightAt || leftId.localeCompare(rightId);
            })
            .slice(0, Math.min(limit, 200));
        },
        markReconciliationAttempt: async (input: {
          readonly companyId: string;
          readonly intentId: string;
          readonly expectedLeaseGeneration: number;
          readonly expectedReconciliationAttemptedAt?: string;
          readonly attemptedAt: string;
        }) => {
          const index = world.deliveries.findIndex((row) => {
            if (row.companyId !== companyId || row.intentId !== input.intentId) return false;
            if (row.leaseGeneration !== input.expectedLeaseGeneration) return false;
            if (row.acknowledgedAt !== undefined) return false;
            // The cursor the page read is the fence, and a page that read none saw NULL: two pages
            // of never-tried rows take the row once between them, whatever their clocks say.
            if ((row.reconciliationAttemptedAt ?? null) !== (input.expectedReconciliationAttemptedAt ?? null)) {
              return false;
            }
            // Monotonic: a stale page cannot move the cursor backwards.
            if (
              row.reconciliationAttemptedAt !== undefined &&
              Date.parse(row.reconciliationAttemptedAt) >= Date.parse(input.attemptedAt)
            ) {
              return false;
            }
            // Still the row the page was read for.
            if (row.state === 'unknown' || row.state === 'review') return true;
            if (row.state === 'failed') return row.requiresReconciliation;
            if (row.state === 'in_flight') {
              return row.claimExpiresAt !== undefined && Date.parse(row.claimExpiresAt) <= Date.parse(input.attemptedAt);
            }
            return false;
          });
          if (index < 0) return false;
          (world.deliveries as OutreachDelivery[])[index] = {
            ...world.deliveries[index]!,
            reconciliationAttemptedAt: input.attemptedAt,
          };
          return true;
        },
        listOutstandingForCase: async (callCompanyId: string, caseId: string) =>
          callCompanyId === companyId ? outstanding(caseId) : [],
        listStrandedContacts: async (callCompanyId: string) =>
          world.deliveries.filter((row) => {
            if (row.companyId !== companyId) return false;
            if (row.state !== 'accepted' || row.acknowledgedAt === undefined) return false;
            const run = world.runs.find(
              (candidate) => candidate.companyId === companyId && candidate.runId === row.runId,
            );
            if (run === undefined) return false;
            if (run.status !== 'running' && run.status !== 'waiting' && run.status !== 'needs_review') {
              return false;
            }
            const published = world.publications.some(
              (publication) => publication.companyId === companyId && publication.runId === run.runId,
            );
            if (published) return false;
            const contact = world.tasks.find(
              (task) =>
                task.companyId === companyId &&
                task.runId === run.runId &&
                task.stepKey === 'contact-merchant',
            );
            return contact !== undefined && contact.state !== 'completed';
          }),
        reconcile: async (input: {
          readonly companyId: string;
          readonly caseId: string;
          readonly runId: string;
          readonly intentId: string;
          readonly expectedLeaseGeneration: number;
          readonly state: 'accepted' | 'failed' | 'review';
          readonly recordedAt: string;
          readonly providerReceiptRef?: string;
          readonly nextAttemptAt?: string;
        }): Promise<OutreachDeliveryResultOutcome> => {
          if (input.state === 'accepted' && (input.providerReceiptRef ?? '').trim() === '') {
            throw new TypeError('an accepted reconciliation must name the provider receipt it records');
          }
          const index = world.deliveries.findIndex(
            (row) => row.companyId === companyId && row.intentId === input.intentId,
          );
          const current = world.deliveries[index];
          if (current === undefined) return { kind: 'fenced', intent: null };
          // The intent must belong to the case and run the lookup was made for.
          if (current.caseId !== input.caseId || current.runId !== input.runId) {
            return { kind: 'fenced', intent: current };
          }
          // Receipt identity is exact: a stored row with no reference is not a wildcard.
          const sameReceipt =
            current.state === 'accepted' &&
            current.acknowledgedAt !== undefined &&
            input.state === 'accepted' &&
            current.providerReceiptRef !== undefined &&
            current.providerReceiptRef === input.providerReceiptRef;
          if (sameReceipt) return { kind: 'already_recorded', intent: current };
          // A row that already carries a settlement — an acceptance, or a refusal the provider
          // wrote down — is not settled again with another one.
          const settledAlready =
            current.acknowledgedAt !== undefined ||
            (current.state === 'failed' && current.providerReceiptRef !== undefined);
          const eligible =
            !settledAlready &&
            current.leaseGeneration === input.expectedLeaseGeneration &&
            ['prepared', 'in_flight', 'failed', 'unknown', 'review'].includes(current.state);
          if (!eligible) return { kind: 'fenced', intent: current };
          const settled: OutreachDelivery = {
            ...current,
            state: input.state,
            claimToken: undefined,
            claimExpiresAt: undefined,
            claimedBy: undefined,
            requiresReconciliation: input.state === 'review',
            // A recovered fact is recorded when it was learned and never moves the send's own
            // attempt timeline: a lookup days later did not attempt to send again.
            reconciliationAttemptedAt: input.recordedAt,
            notBefore: input.nextAttemptAt,
            ...(input.state === 'accepted' ? { acknowledgedAt: input.recordedAt } : {}),
            ...(input.providerReceiptRef === undefined
              ? {}
              : { providerReceiptRef: input.providerReceiptRef }),
          };
          (world.deliveries as OutreachDelivery[])[index] = settled;
          return { kind: 'recorded', intent: settled };
        },
      },
      evidence: {
        findById: async (callCompanyId: string, evidenceId: string) =>
          world.evidence.find(
            (row) =>
              row.companyId === callCompanyId &&
              row.companyId === companyId &&
              row.evidenceId === evidenceId,
          ) ?? null,
        recordInboxEvent: async (input: {
          readonly companyId: string;
          readonly event: Omit<OutreachInboxEvent, 'contractVersion'>;
        }) => {
          const existing = world.inbox.find(
            (row) =>
              row.companyId === companyId &&
              row.providerAccountRef === input.event.providerAccountRef &&
              row.eventId === input.event.eventId,
          );
          if (existing !== undefined) return { kind: 'duplicate' as const, event: existing };
          const stored: OutreachInboxEvent = { contractVersion: '1.0', ...input.event };
          (world.inbox as OutreachInboxEvent[]).push(stored);
          return { kind: 'recorded' as const, event: stored };
        },
        linkInboxEvent: async (input: {
          readonly companyId: string;
          readonly providerAccountRef: string;
          readonly eventId: string;
          readonly intentId: string;
          readonly evidenceId?: string;
          readonly state: OutreachInboxEvent['state'];
        }) => {
          const index = world.inbox.findIndex(
            (row) =>
              row.companyId === companyId &&
              row.providerAccountRef === input.providerAccountRef &&
              row.eventId === input.eventId,
          );
          const current = world.inbox[index];
          if (current === undefined) return;
          (world.inbox as OutreachInboxEvent[])[index] = {
            ...current,
            intentId: input.intentId,
            state: input.state,
            ...(input.evidenceId === undefined ? {} : { evidenceId: input.evidenceId }),
          };
        },
        /**
         * The repository's own disposition: the send's state chooses held or accepted, a different
         * earlier answer is a conflict, and a run that is not live quarantines the answer unless
         * the intake opted into keeping it for a review nothing has closed — for the send that run
         * really dispatched, which `deliveryMayHoldReply` decides from the row itself.
         */
        recordEvidence: async (input: {
          readonly companyId: string;
          readonly evidence: Omit<OutreachEvidence, 'contractVersion'>;
          readonly allowRunInReview?: boolean;
        }) => {
          const duplicate = world.evidence.find(
            (row) => row.companyId === companyId && row.dedupeKey === input.evidence.dedupeKey,
          );
          if (duplicate !== undefined) return { kind: 'duplicate' as const, evidence: duplicate };
          const run = world.runs.find(
            (row) => row.companyId === companyId && row.runId === input.evidence.runId,
          );
          const intent = world.deliveries.find(
            (row) => row.companyId === companyId && row.intentId === input.evidence.intentId,
          );
          if (run === undefined || intent === undefined) {
            throw new TypeError('the answer names no run or send intent in this company');
          }
          const prior = world.evidence.find(
            (row) =>
              row.companyId === companyId &&
              row.runId === input.evidence.runId &&
              (row.state === 'pending_acknowledgement' || row.state === 'accepted'),
          );
          const published = world.publications.some(
            (row) => row.companyId === companyId && row.runId === input.evidence.runId,
          );
          const live = run.status === 'running' || run.status === 'waiting';
          const heldForReceipt =
            input.allowRunInReview === true &&
            run.status === 'needs_review' &&
            run.caseId === input.evidence.caseId &&
            !published &&
            deliveryMayHoldReply(intent, {
              companyId,
              caseId: run.caseId,
              runId: input.evidence.runId,
              ...(run.grantId === undefined ? {} : { grantId: run.grantId }),
            });
          let state: OutreachEvidence['state'] =
            intent.state === 'accepted' ? 'accepted' : 'pending_acknowledgement';
          if (prior !== undefined && prior.answer !== input.evidence.answer) state = 'conflicting';
          if (!live && !heldForReceipt) state = 'quarantined';
          const stored: OutreachEvidence = { contractVersion: '1.0', ...input.evidence, state };
          (world.evidence as OutreachEvidence[]).push(stored);
          if (state === 'conflicting') return { kind: 'conflict' as const, evidence: stored };
          if (state === 'accepted') {
            wakeEvidenceStep(stored.runId, stored.taskId, stored.expiresAt, stored.recordedAt);
          }
          return { kind: 'recorded' as const, evidence: stored };
        },
        listForRun: async (callCompanyId: string, runId: string) =>
          world.evidence.filter((row) => row.companyId === companyId && row.runId === runId),
        listPending: async (callCompanyId: string) =>
          world.evidence.filter(
            (row) => row.companyId === companyId && row.state === 'pending_acknowledgement',
          ),
        purgeExpired: async () => 0,
        listPendingForIntent: async (callCompanyId: string, intentId: string) =>
          world.evidence.filter(
            (row) =>
              row.companyId === companyId &&
              row.intentId === intentId &&
              row.state === 'pending_acknowledgement',
          ),
        hasAttachedEvent: async (callCompanyId: string, intentId: string) =>
          world.inbox.some(
            (row) => row.companyId === companyId && row.intentId === intentId && row.state === 'attached',
          ),
        acceptPending: async (input: {
          readonly companyId: string;
          readonly evidenceId: string;
          readonly acceptedAt: string;
        }) => {
          const index = world.evidence.findIndex(
            (row) => row.companyId === companyId && row.evidenceId === input.evidenceId,
          );
          const current = world.evidence[index];
          if (current === undefined || current.state !== 'pending_acknowledgement') return current ?? null;
          const intent = world.deliveries.find(
            (row) => row.companyId === companyId && row.intentId === current.intentId,
          );
          if (intent === undefined || intent.state !== 'accepted') return current;
          const accepted: OutreachEvidence = { ...current, state: 'accepted' };
          (world.evidence as OutreachEvidence[])[index] = accepted;
          // The repository opens the evidence step in the same transaction that accepts the
          // answer. It only clears `pending`; whether the step may be claimed is the claim's
          // own dependency check.
          wakeEvidenceStep(accepted.runId, accepted.taskId, accepted.expiresAt, input.acceptedAt);
          return accepted;
        },
      },
      publications: {
        findForRun: async (callCompanyId: string, runId: string) =>
          world.publications.find((row) => row.companyId === companyId && row.runId === runId) ?? null,
        publish: async (publication: OutreachPublication) => {
          const existing = world.publications.find(
            (row) => row.companyId === companyId && row.runId === publication.runId,
          );
          if (existing !== undefined) {
            return { kind: 'already_published' as const, publication: existing };
          }
          (world.publications as OutreachPublication[]).push(publication);
          return { kind: 'published' as const, publication };
        },
      },
      audit: {
        append: async (event: CoordinationAuditEvent) => {
          (world.audits as CoordinationAuditEvent[]).push(event);
        },
        listForRun: async (callCompanyId: string, runId: string) =>
          world.audits.filter((row) => row.companyId === companyId && row.runId === runId),
      },
    };

    // Only the coordination namespace is exercised by these paths.
    return { coordination } as unknown as CoordinationScope;
  }
}

export const TEST_POLICY: OutreachPolicyPort = {
  current: async () => ({ policyVersion: '2.0.0', outcome: 'allow', reason: 'allowed', enabled: true }),
};

export const TEST_AUTHORITY: OutreachAuthorityPort = {
  current: async () => ({ kind: 'verified' }),
};

export const TEST_DIRECTORY: OutreachDirectoryPort = {
  current: async () => ({ directoryId: 'fixture-directory', version: '2026-04-01.1' }),
  resolve: async () => ({
    directoryId: 'fixture-directory',
    directoryVersion: '2026-04-01.1',
    merchantRef: 'merchant.step-free.alpha',
    displayName: 'Alpha Community Hall',
    channel: 'email',
    destinationRef: DESTINATION_REF,
    merchantPrincipalRef: 'principal.merchant.alpha',
    verification: 'sandbox_verified',
  }),
  destination: async () => ({
    destinationRef: DESTINATION_REF,
    address: 'step-free@fixture.merchant.example',
  }),
};

/** A transport whose lookup answers from a map, and which refuses to send at all. */
export function testTransport(world: World, receipts: Record<string, string>): OutreachTransportPort {
  return {
    transportId: 'fixture-transport',
    // This fixture ledger accounts for every send it was asked to make, so an absent answer
    // here really is an absence.
    guarantees: { idempotentSend: true, lookupSupported: true, absenceIsFinal: true },
    send: async () => {
      throw new Error('these tests must not perform a send');
    },
    lookup: async (input: { readonly companyId: string; readonly sendKey: string }) => {
      world.lookups.push(input.sendKey);
      const receipt = receipts[input.sendKey];
      return receipt === undefined
        ? { kind: 'not_found' }
        : { kind: 'found', providerReceiptRef: receipt, acceptedAt: NOW };
    },
  };
}

/**
 * The audit row the coordinator writes when it puts a run into operator review.
 *
 * Tests that start from a run already in review seed this, because the cause is what a resume
 * decides on: it is the durable, narrow basis that says whether a settled send could release it.
 */
export function reviewOpenedAudit(input: {
  readonly run: CoordinationRun;
  readonly cause: string;
  readonly at?: string;
  readonly reason?: string;
}): CoordinationAuditEvent {
  return {
    contractVersion: '1.0',
    eventId: `00000000-0000-4000-8000-00000000a${(input.cause.length % 10).toString()}a1`,
    companyId: input.run.companyId,
    caseId: input.run.caseId,
    runId: input.run.runId,
    occurredAt: input.at ?? NOW,
    kind: 'operator_review_opened',
    actorKind: 'service',
    reason: input.reason ?? 'the send outcome is unknown',
    detail: { cause: input.cause },
  };
}

/** A transport whose lookup reports the refusals it recorded, and which refuses to send. */
export function refusingTransport(world: World, refusals: Record<string, string>): OutreachTransportPort {
  return {
    transportId: 'fixture-transport',
    // The fixture ledger records its own refusals, so a refusal is an answer that exists — and
    // this transport still does not claim its directory accounts for every send.
    guarantees: { idempotentSend: true, lookupSupported: true },
    send: async () => {
      throw new Error('these tests must not perform a send');
    },
    lookup: async (input: { readonly companyId: string; readonly sendKey: string }) => {
      world.lookups.push(input.sendKey);
      const receipt = refusals[input.sendKey];
      return receipt === undefined
        ? { kind: 'not_found' as const }
        : { kind: 'rejected' as const, providerReceiptRef: receipt, rejectedAt: NOW };
    },
  };
}

/**
 * A benign authenticated reply body, with the size of the envelope it arrived in.
 *
 * The guard suites decide these, so the flows that are about something else hand over content
 * that would pass any reasonable policy: fixed, short and about the fixture question. The size
 * is the length of the body, which is what a measured envelope of plain ASCII would be.
 */
export function benignReplyContent(text = 'Yes, that is fine.'): {
  readonly text: string;
  readonly envelopeBytes: number;
} {
  return { text, envelopeBytes: text.length };
}

/**
 * A content guard that allows everything, for the flows these tests are about.
 *
 * It records what it was asked so a test can assert the boundary was reached with the exact
 * candidate, and it never decides anything about content itself.
 */
export function allowingGuard(): CoordinationContentGuardPort & {
  readonly replies: CoordinationReplyContentInput[];
  readonly sends: CoordinationSendContentInput[];
  readonly publications: CoordinationPublicationContentInput[];
} {
  const replies: CoordinationReplyContentInput[] = [];
  const sends: CoordinationSendContentInput[] = [];
  const publications: CoordinationPublicationContentInput[] = [];
  let sequence = 0;
  const allow = () => {
    sequence += 1;
    return { kind: 'allow' as const, decisionId: `guard-decision-${sequence}` };
  };
  return {
    replies,
    sends,
    publications,
    guardReplyWithin: async (_scope, input) => {
      replies.push(input);
      return allow();
    },
    guardSendWithin: async (_scope, input) => {
      sends.push(input);
      return allow();
    },
    guardPublicationWithin: async (_scope, input) => {
      publications.push(input);
      return allow();
    },
  };
}

export type GuardVerdictScript = {
  readonly reply?: 'allow' | 'withhold' | 'unavailable' | 'throw';
  readonly send?: 'allow' | 'withhold' | 'unavailable' | 'throw';
  readonly publication?: 'allow' | 'withhold' | 'unavailable' | 'throw';
};

/**
 * A content guard that decides as the test says and counts what it decided.
 *
 * The counts are the point: a withheld or unavailable decision must leave the durable effect
 * at zero, so a test asserts on the store rather than on a narration of what happened.
 */
export function scriptedGuard(script: GuardVerdictScript = {}): CoordinationContentGuardPort & {
  readonly replyCalls: CoordinationReplyContentInput[];
  readonly sendCalls: CoordinationSendContentInput[];
  readonly publicationCalls: CoordinationPublicationContentInput[];
} {
  const replyCalls: CoordinationReplyContentInput[] = [];
  const sendCalls: CoordinationSendContentInput[] = [];
  const publicationCalls: CoordinationPublicationContentInput[] = [];
  let sequence = 0;
  const decide = (kind: GuardVerdictScript[keyof GuardVerdictScript]): CoordinationContentVerdict => {
    switch (kind ?? 'allow') {
      case 'withhold':
        return { kind: 'withhold', code: 'policy_denied', detail: 'the fixture policy refused this content' };
      case 'unavailable':
        return { kind: 'unavailable', detail: 'the fixture guard has no settings' };
      case 'throw':
        throw new Error('the fixture guard failed');
      case 'allow': {
        sequence += 1;
        return { kind: 'allow', decisionId: `guard-decision-${sequence}` };
      }
    }
  };
  return {
    replyCalls,
    sendCalls,
    publicationCalls,
    guardReplyWithin: async (_scope, input) => {
      replyCalls.push(input);
      return decide(script.reply);
    },
    guardSendWithin: async (_scope, input) => {
      sendCalls.push(input);
      return decide(script.send);
    },
    guardPublicationWithin: async (_scope, input) => {
      publicationCalls.push(input);
      return decide(script.publication);
    },
  };
}

export function depsFor(input: {
  readonly store: CoordinationStore;
  readonly clock: FixedClock;
  readonly ids: CoordinationIdSource;
  readonly transport: OutreachTransportPort;
}): CoordinationDeps {
  return {
    store: input.store,
    clock: input.clock,
    ids: input.ids,
    directory: TEST_DIRECTORY,
    policy: TEST_POLICY,
    authority: TEST_AUTHORITY,
    transport: input.transport,
    outreach: { requestSend: async () => ({ kind: 'approved' }) },
    evidence: { interpret: async (projection) => ({ kind: 'answer', answer: projection.answer }) },
    contentGuard: allowingGuard(),
    providerAccountRef: PROVIDER_ACCOUNT,
    directoryId: 'fixture-directory',
    replyHandleKey: 'fixture-reply-handle-key',
    leaseMs: 60_000,
    consentTtlMs: 24 * 60 * 60 * 1000,
    maxSendAttempts: 3,
    retryBackoffMs: 60_000,
  };
}
