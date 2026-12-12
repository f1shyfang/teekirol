import { readFileSync } from 'node:fs';
import path from 'node:path';

import {
  approvalSchema,
  caseSchema,
  caseSnapshotSchema,
  CONTRACT_VERSION,
  policyDecisionSchema,
} from '@teekirol/shared-types';
import type {
  ActionProposal,
  Approval,
  AuthenticatedActor,
  CaseSnapshot,
  Operation,
  PolicyDecision,
  ServiceCase,
  Verification,
} from '@teekirol/shared-types';

import { ExecutionService } from '../execution-service.js';
import { HandoffService } from '../handoff-service.js';
import { RecoveryService } from '../recovery-service.js';
import {
  FakeConnector,
  FakeExecutionStore,
  FakePolicyRegistry,
  FixedClock,
  SequentialIds,
} from '../testing/fakes.js';

/**
 * Test support: the shared fixtures are the source of every record, so the tests exercise
 * the published contracts rather than hand-built shapes. Fixtures are contract evidence,
 * not provider evidence; no fixture is treated as a real backend response.
 */

export function repoRoot(): string {
  const explicit = process.env.TEEKIROL_REPO_ROOT;
  if (explicit !== undefined && explicit !== '') return explicit;
  let directory = process.cwd();
  for (let depth = 0; depth < 8; depth += 1) {
    try {
      readFileSync(path.join(directory, 'pnpm-workspace.yaml'), 'utf8');
      return directory;
    } catch {
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }
  throw new Error('run the tests from the repository root, or set TEEKIROL_REPO_ROOT');
}

export function loadFixture<T = unknown>(relativePath: string): T {
  const file = path.join(repoRoot(), 'packages/shared-types/fixtures/v1', relativePath);
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

export interface ExecutionWorld {
  readonly store: FakeExecutionStore;
  readonly connector: FakeConnector;
  readonly policy: FakePolicyRegistry;
  readonly clock: FixedClock;
  readonly ids: SequentialIds;
  readonly execution: ExecutionService;
  readonly recovery: RecoveryService;
  readonly handoff: HandoffService;
  readonly snapshot: CaseSnapshot;
  readonly customer: AuthenticatedActor;
  readonly operator: AuthenticatedActor;
  readonly serviceCase: ServiceCase;
  readonly proposal: ActionProposal;
  readonly verification: Verification;
  readonly decision: PolicyDecision;
  readonly approval: Approval | null;
  readonly operation: Operation;
  readonly companyId: string;
  readonly caseId: string;
}

interface WorldRecords {
  readonly snapshot: CaseSnapshot;
  readonly serviceCase: ServiceCase;
  readonly agent: AuthenticatedActor;
  readonly operator: AuthenticatedActor;
  readonly proposal: ActionProposal;
  readonly verification: Verification;
  readonly decision: PolicyDecision;
  readonly approval: Approval | null;
  readonly policy: { policyId: string; version: string };
  readonly guarantees: { idempotentWrite: boolean; lookupSupported: boolean };
}

function required<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`the fixture is missing its ${label}`);
  return value;
}

async function buildWorld(records: WorldRecords, now: string): Promise<ExecutionWorld> {
  const clock = new FixedClock(now);
  const ids = new SequentialIds();
  const store = new FakeExecutionStore(clock, ids);
  const connector = new FakeConnector(records.guarantees, clock);
  const policy = new FakePolicyRegistry();
  policy.set(records.proposal.action, records.policy);

  store.seed({
    actors: [records.agent, records.operator],
    cases: [records.serviceCase],
    proposals: [records.proposal],
    verifications: [records.verification],
    decisions: [records.decision],
    ...(records.approval === null ? {} : { approvals: [records.approval] }),
  });

  const execution = new ExecutionService({
    store,
    connectors: { forAction: () => connector },
    policy,
    clock,
    ids,
    leaseTtlMs: 30_000,
  });

  const operation = await execution.prepare({
    companyId: records.serviceCase.companyId,
    caseId: records.serviceCase.caseId,
    proposalId: records.proposal.proposalId,
    action: records.proposal.action,
    parametersDigest: records.proposal.parametersDigest,
    connectorId: connector.connectorId,
    guarantees: connector.guarantees,
  });

  const recovery = new RecoveryService({ store, execution, clock });
  const handoff = new HandoffService({ store, clock, ids });
  // Preparing the world is not the scenario under test, so no fault survives it: a test arms the
  // named boundary it means after this point.
  store.resetFaults();

  return {
    store,
    connector,
    policy,
    clock,
    ids,
    execution,
    recovery,
    handoff,
    snapshot: records.snapshot,
    customer: records.agent,
    operator: records.operator,
    serviceCase: records.serviceCase,
    proposal: records.proposal,
    verification: records.verification,
    decision: records.decision,
    approval: records.approval,
    operation,
    companyId: records.serviceCase.companyId,
    caseId: records.serviceCase.caseId,
  };
}

export interface BookingWorldOptions {
  /** The business disposition the recorded policy decision carries. Defaults to the fixture. */
  readonly outcome?: PolicyDecision['outcome'];
  /**
   * How a decision that requires an approval was answered. Absent means no approval record at
   * all, which is the refused case.
   */
  readonly approval?: 'approved' | 'pending';
}

/** The approval role a booking change above the free threshold asks for. */
const BOOKING_APPROVER_ROLE = 'booking_supervisor';

/**
 * The booking pilot, resumed just before dispatch: verified, quoted, confirmed by the
 * customer, and not yet written. The disposition is the only thing a caller changes, so a
 * denial, an approval that is still missing and an approved release run the same workflow.
 */
export async function bookingWorld(options: BookingWorldOptions = {}): Promise<ExecutionWorld> {
  const snapshot = caseSnapshotSchema.parse(loadFixture('valid/case-snapshot.booking-confirmed.json'));
  const agent = required(snapshot.actors.find((actor) => actor.kind === 'customer'), 'customer actor');
  const operator = required(snapshot.actors.find((actor) => actor.kind === 'operator'), 'operator actor');
  const proposal = required(snapshot.proposal, 'action proposal');
  const recorded = required(snapshot.decision, 'policy decision');
  const requiresApproval = options.outcome === 'require_approval';
  const decision: PolicyDecision = policyDecisionSchema.parse({
    ...recorded,
    ...(options.outcome === undefined ? {} : { outcome: options.outcome }),
    ...(requiresApproval
      ? {
          approvalRequirement: {
            approverRole: BOOKING_APPROVER_ROLE,
            threshold: { amountMinor: 1500, currency: 'AUD' },
          },
        }
      : {}),
  });
  const approval: Approval | null =
    requiresApproval && options.approval !== undefined
      ? approvalSchema.parse({
          contractVersion: CONTRACT_VERSION,
          approvalId: 'eeeeeeee-0000-4000-8000-000000000021',
          companyId: recorded.companyId,
          caseId: recorded.caseId,
          proposalId: proposal.proposalId,
          decisionId: decision.decisionId,
          parametersDigest: proposal.parametersDigest,
          requestedAt: '2026-03-04T02:18:30.000Z',
          requestedBy: { kind: 'automation' },
          requirement: {
            approverRole: BOOKING_APPROVER_ROLE,
            threshold: { amountMinor: 1500, currency: 'AUD' },
          },
          status: options.approval,
          ...(options.approval === 'approved'
            ? {
                decision: {
                  decidedBy: { actorId: operator.actorId, role: BOOKING_APPROVER_ROLE },
                  decidedAt: '2026-03-04T02:19:00.000Z',
                },
                authorization: { validUntil: '2026-03-04T03:15:00.000Z' },
              }
            : {}),
        })
      : null;

  const serviceCase = caseSchema.parse({
    ...snapshot.case,
    status: 'open',
    owner: { kind: 'automation', claimVersion: 1, automationPaused: false },
    pendingActions: [],
    lastConfirmedStep: {
      stepId: 'confirmed-1',
      step: 'parameters_confirmed',
      recordedAt: '2026-03-04T02:17:00.000Z',
    },
    updatedAt: '2026-03-04T02:18:00.000Z',
  });

  return buildWorld(
    {
      snapshot,
      serviceCase,
      agent,
      operator,
      proposal,
      verification: required(snapshot.verification, 'scoped verification'),
      decision,
      approval,
      policy: { policyId: 'booking-changes', version: '3.2.0' },
      guarantees: { idempotentWrite: true, lookupSupported: true },
    },
    '2026-03-04T02:19:30.000Z',
  );
}

/**
 * The refund workflow above the approval threshold: the decision requires approval and the
 * shared fixture records an approved one, bound to the same parameters.
 */
export async function refundWorld(options: { withApproval?: boolean } = {}): Promise<ExecutionWorld> {
  const snapshot = caseSnapshotSchema.parse(loadFixture('valid/case-snapshot.refund-awaiting-approval.json'));
  const agent = required(snapshot.actors.find((actor) => actor.kind === 'customer'), 'customer actor');
  const operator = required(snapshot.actors.find((actor) => actor.kind === 'operator'), 'operator actor');
  const approval = options.withApproval === false
    ? null
    : approvalSchema.parse(loadFixture('valid/approval.approved-refund.json'));

  return buildWorld(
    {
      snapshot,
      serviceCase: snapshot.case,
      agent,
      operator,
      proposal: required(snapshot.proposal, 'action proposal'),
      verification: required(snapshot.verification, 'scoped verification'),
      decision: required(snapshot.decision, 'policy decision'),
      approval,
      policy: { policyId: 'refunds', version: '5.0.1' },
      guarantees: { idempotentWrite: false, lookupSupported: true },
    },
    '2026-03-04T02:19:30.000Z',
  );
}

/** A handoff request carrying the summary the operator needs, derived from the case. */
export function handoffRequest(world: ExecutionWorld, overrides: Partial<{ handoffId: string; expectedClaimVersion: number }> = {}) {
  return {
    companyId: world.companyId,
    caseId: world.caseId,
    handoffId: overrides.handoffId ?? '11111111-0000-4000-8000-0000000000aa',
    operatorId: world.operator.actorId,
    queueId: 'concierge-review',
    reason: 'uncertain_operation' as const,
    summary: {
      request: 'Move booking BK-88213 to Friday 6 March at 10:00.',
      nextStep: 'Check the booking record, then confirm the new time with the customer.',
    },
    requestedBy: { kind: 'automation' as const },
    expectedClaimVersion: overrides.expectedClaimVersion ?? 1,
  };
}

export function dispatchRequest(world: ExecutionWorld, correlationId = 'voice-call-1') {
  return {
    companyId: world.companyId,
    operationId: world.operation.operationId,
    actorId: world.customer.actorId,
    correlationId,
  };
}
