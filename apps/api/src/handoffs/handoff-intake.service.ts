import {
  CONTRACT_VERSION,
  explanationSchema,
  handoffReasonSchema,
  handoffSchema,
  uuidSchema,
  type AuditEvent,
  type HandoffReason,
} from '@teekirol/shared-types';

import { buildHandoffView, deriveNextStep, verificationStatusOf, type HandoffView } from './domain/detail.js';
import type { HandoffRecordPort, OperatorAuditPort, OperatorCaseStore, OperatorRuntime } from './domain/ports.js';
import { systemRuntime } from './domain/runtime.js';
import {
  conflict,
  errorDetail,
  fail,
  notFound,
  ok,
  type OperatorResult,
} from './domain/results.js';

export interface HandoffIntakePorts {
  readonly caseStore: OperatorCaseStore;
  readonly handoffRecords: HandoffRecordPort;
  readonly audit: OperatorAuditPort;
}

export interface RequestHandoffInput {
  readonly companyId: string;
  readonly caseId: string;
  /**
   * Who asked for the transfer. A customer asking for a transfer is recorded without an
   * attempted write: the handoff stays `requested` and automation is not paused until an
   * operator accepts it.
   */
  readonly requestedBy: {
    readonly kind: 'customer' | 'automation' | 'operator';
    readonly actorId?: string;
  };
  readonly reason: HandoffReason;
  /** Defaults to the case's own request summary. */
  readonly requestSummary?: string;
  /** Defaults to a next step derived from the case records. */
  readonly nextStep?: string;
}

export interface HandoffRequestOutcome {
  readonly handoff: HandoffView;
  /** True when an open handoff for this case was returned instead of a new one. */
  readonly reused: boolean;
}

const REQUESTED_BY_KINDS: readonly RequestHandoffInput['requestedBy']['kind'][] = [
  'customer',
  'automation',
  'operator',
];

/**
 * Records a handoff request before any operator owns the case.
 *
 * Used by channels and automation when a customer asks for a person, and by the operator
 * console when an operator logs a customer's spoken request. It writes one `requested`
 * handoff with a summary read from the case records, and does nothing else: no ownership
 * change, no pause and no backend call. A repeated request returns the open handoff, so
 * duplicate channel deliveries cannot create two queue items.
 */
export class HandoffIntakeService {
  private readonly caseStore: OperatorCaseStore;
  private readonly handoffRecords: HandoffRecordPort;
  private readonly audit: OperatorAuditPort;
  private readonly runtime: OperatorRuntime;

  constructor(ports: HandoffIntakePorts, runtime: OperatorRuntime = systemRuntime) {
    this.caseStore = ports.caseStore;
    this.handoffRecords = ports.handoffRecords;
    this.audit = ports.audit;
    this.runtime = runtime;
  }

  async requestHandoff(input: RequestHandoffInput): Promise<OperatorResult<HandoffRequestOutcome>> {
    try {
      const invalid = validateRequest(input);
      if (invalid !== null) return fail(invalid);

      const now = this.runtime.now();
      const snapshot = await this.caseStore.findSnapshot(input.companyId, input.caseId, now);
      if (snapshot === null || snapshot.case.companyId !== input.companyId) return notFound();
      if (snapshot.case.status === 'resolved' || snapshot.case.status === 'closed') {
        return conflict(
          'This case is already resolved.',
          'A resolved case does not need a handoff; start a new case for a new request.',
        );
      }

      const existing = await this.handoffRecords.findActive(input.companyId, input.caseId);
      if (existing !== null && existing.caseId === input.caseId && existing.companyId === input.companyId) {
        return ok({ handoff: buildHandoffView(existing), reused: true });
      }

      const handoff = handoffSchema.parse({
        contractVersion: CONTRACT_VERSION,
        handoffId: this.runtime.newId(),
        companyId: input.companyId,
        caseId: input.caseId,
        createdAt: now,
        reason: input.reason,
        status: 'requested',
        requestedBy: {
          kind: input.requestedBy.kind,
          ...(input.requestedBy.actorId === undefined ? {} : { actorId: input.requestedBy.actorId }),
        },
        summary: {
          request: input.requestSummary ?? snapshot.case.request.summary,
          verificationStatus: verificationStatusOf(snapshot, now),
          ...(snapshot.decision === undefined ? {} : { policyDecisionId: snapshot.decision.decisionId }),
          attemptedOperationIds: snapshot.operations.map((operation) => operation.operationId).slice(0, 20),
          nextStep: input.nextStep ?? deriveNextStep(snapshot, now),
        },
        automationPaused: false,
      });

      const stored = await this.handoffRecords.create(handoff);
      await this.recordAudit(input.companyId, input.caseId, input, now);
      return ok({ handoff: buildHandoffView(stored), reused: false });
    } catch (error) {
      return fail({
        code: 'upstream_unavailable',
        message: 'The handoff could not be recorded. Reload the case before trying again.',
        detail: errorDetail(error),
      });
    }
  }

  private async recordAudit(
    companyId: string,
    caseId: string,
    input: RequestHandoffInput,
    occurredAt: string,
  ): Promise<void> {
    const event: AuditEvent = {
      contractVersion: CONTRACT_VERSION,
      eventId: this.runtime.newId(),
      companyId,
      caseId,
      occurredAt,
      kind: 'handoff_started',
      ...(input.requestedBy.actorId === undefined ? {} : { actorId: input.requestedBy.actorId }),
      details: {
        reason: input.reason,
        requestedByKind: input.requestedBy.kind,
        handoffRequestOnly: true,
      },
    };
    await this.audit.append(event);
  }
}

function validateRequest(input: RequestHandoffInput): {
  code: 'invalid_request';
  message: string;
  detail: string;
} | null {
  if (!uuidSchema.safeParse(input.companyId).success) {
    return { code: 'invalid_request', message: 'The handoff request is not valid.', detail: 'companyId must be a UUID.' };
  }
  if (!uuidSchema.safeParse(input.caseId).success) {
    return { code: 'invalid_request', message: 'The handoff request is not valid.', detail: 'caseId must be a UUID.' };
  }
  if (!handoffReasonSchema.safeParse(input.reason).success) {
    return {
      code: 'invalid_request',
      message: 'The handoff request is not valid.',
      detail: 'reason must be a contract handoff reason.',
    };
  }
  if (!REQUESTED_BY_KINDS.includes(input.requestedBy.kind)) {
    return {
      code: 'invalid_request',
      message: 'The handoff request is not valid.',
      detail: 'requestedBy.kind must be customer, automation or operator.',
    };
  }
  if (input.requestedBy.actorId !== undefined && !uuidSchema.safeParse(input.requestedBy.actorId).success) {
    return {
      code: 'invalid_request',
      message: 'The handoff request is not valid.',
      detail: 'requestedBy.actorId must be a UUID.',
    };
  }
  if (input.requestSummary !== undefined && (input.requestSummary.length < 1 || input.requestSummary.length > 8000)) {
    return {
      code: 'invalid_request',
      message: 'The handoff request is not valid.',
      detail: 'requestSummary must be between 1 and 8000 characters.',
    };
  }
  if (input.nextStep !== undefined && !explanationSchema.safeParse(input.nextStep).success) {
    return {
      code: 'invalid_request',
      message: 'The handoff request is not valid.',
      detail: 'nextStep must be between 1 and 500 characters.',
    };
  }
  return null;
}
