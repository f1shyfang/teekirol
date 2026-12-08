import type {
  ActionProposal,
  Approval,
  AuthenticatedActor,
  PolicyDecision,
  ServiceCase,
} from '@teekirol/shared-types';
import {
  PolicyRegistry,
  approvalDeadline,
  approvalDecidedAuditEvent,
  createApprovalRequest,
  decideApproval,
  policyEvaluatedAuditEvent,
  validateApprovalForConsumption,
  type ApprovalRefusal,
  type EscalationResolution,
  type PolicyRepository,
} from '@teekirol/workflow-engine/dist/policy/index.js';

import type {
  ApprovalAuditPort,
  ApprovalCaseStore,
  ApprovalStore,
  OperatorSession,
} from './ports.js';

/**
 * Operator-facing approval use cases.
 *
 * The service is the only place that turns a policy outcome into an approval request,
 * applies an operator decision, and tells the execution layer whether an approval still
 * authorises a write. It reads the case, re-evaluates the policy at the moment of the
 * action instead of trusting a decision carried in a conversation, and writes an audit
 * event for every evaluation and every decision, including refused approvals.
 *
 * `now` is always supplied by the caller so replaying a request produces the same
 * decision, and no method reads the clock.
 */

export interface ApprovalsDependencies {
  readonly policies: PolicyRepository;
  readonly approvals: ApprovalStore;
  readonly cases: ApprovalCaseStore;
  readonly audit: ApprovalAuditPort;
  /** Minutes an approval stays usable for decision and consumption. Default 60. */
  readonly validityMinutes?: number;
}

export type ApprovalBlockReason = 'case_not_found' | 'policy_review' | 'policy_denied' | 'stale_decision';

export type ApprovalRequestOutcome =
  | {
      readonly kind: 'approval_required';
      readonly decision: PolicyDecision;
      readonly approval: Approval;
      readonly escalation: EscalationResolution;
    }
  | { readonly kind: 'already_decided'; readonly decision: PolicyDecision; readonly approval: Approval }
  | { readonly kind: 'no_approval_needed'; readonly decision: PolicyDecision }
  | {
      readonly kind: 'blocked';
      readonly reason: ApprovalBlockReason;
      readonly detail: string;
      readonly decision: PolicyDecision | null;
    };

export type ApprovalDecisionOutcome =
  | { readonly kind: 'approved'; readonly approval: Approval }
  | { readonly kind: 'rejected'; readonly approval: Approval }
  | { readonly kind: 'refused'; readonly approval: Approval; readonly refusals: readonly ApprovalRefusal[] }
  | { readonly kind: 'expired'; readonly approval: Approval; readonly refusals: readonly ApprovalRefusal[] }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'blocked'; readonly reason: 'case_not_found'; readonly detail: string };

export type ApprovalConsumptionOutcome =
  | {
      readonly kind: 'authorised';
      readonly approval: Approval;
      readonly decision: PolicyDecision;
      readonly proposal: ActionProposal;
    }
  | { readonly kind: 'blocked'; readonly refusals: readonly ApprovalRefusal[] }
  | { readonly kind: 'not_found' };

export interface PendingApprovalView {
  readonly approvalId: string;
  readonly caseId: string;
  readonly proposalId: string;
  readonly decisionId: string;
  readonly action?: ActionProposal['action'];
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly approverRole: string;
  readonly thresholdMinor?: number;
  readonly currency?: string;
  readonly parametersDigest: string;
  readonly requestSummary?: string;
  readonly policyVersion?: string;
  readonly escalation?: EscalationResolution;
}

export interface RequestApprovalInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly now: string;
  readonly requestedBy?: { readonly kind: 'automation' | 'operator'; readonly actorId?: string };
  readonly region?: string;
}

export interface EvaluateProposalInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly now: string;
  readonly region?: string;
}

export interface DecideApprovalCommand {
  readonly companyId: string;
  readonly approvalId: string;
  readonly session: OperatorSession;
  readonly outcome: 'approve' | 'reject';
  readonly note?: string;
  readonly now: string;
}

export interface CheckApprovalInput {
  readonly companyId: string;
  readonly approvalId: string;
  readonly now: string;
  /** The proposal about to be dispatched; defaults to the case's current proposal. */
  readonly proposal?: ActionProposal;
  readonly decision?: PolicyDecision;
}

interface ResolvedContext {
  readonly context: NonNullable<Awaited<ReturnType<ApprovalCaseStore['readApprovalContext']>>>;
  readonly decision: PolicyDecision;
}

export class ApprovalService {
  private readonly registry: PolicyRegistry;
  private readonly dependencies: ApprovalsDependencies;

  constructor(dependencies: ApprovalsDependencies) {
    this.dependencies = dependencies;
    this.registry = new PolicyRegistry(dependencies.policies);
  }

  /** Evaluate the case's confirmed proposal against the company's current policy. */
  async evaluateProposal(input: EvaluateProposalInput): Promise<PolicyDecision | null> {
    const context = await this.dependencies.cases.readApprovalContext({
      companyId: input.companyId,
      caseId: input.caseId,
    });
    if (context === null) return null;

    const decision = await this.registry.evaluateProposal({
      proposal: context.proposal,
      now: input.now,
      ...(input.region === undefined ? {} : { region: input.region }),
    });
    await this.dependencies.audit.append(policyEvaluatedAuditEvent(decision));
    return decision;
  }

  /**
   * Create the approval request an above-threshold action needs.
   *
   * Nothing is dispatched here: the outcome tells the caller to pause the action until
   * an operator with the required role approves these exact parameters.
   */
  async requestApproval(input: RequestApprovalInput): Promise<ApprovalRequestOutcome> {
    const context = await this.dependencies.cases.readApprovalContext({
      companyId: input.companyId,
      caseId: input.caseId,
    });
    if (context === null) {
      return { kind: 'blocked', reason: 'case_not_found', detail: 'the case is not available to this company', decision: null };
    }

    const decision = await this.registry.evaluateProposal({
      proposal: context.proposal,
      now: input.now,
      ...(input.region === undefined ? {} : { region: input.region }),
    });

    if (context.recordedDecision !== undefined && context.recordedDecision.decisionId !== decision.decisionId) {
      await this.dependencies.audit.append(policyEvaluatedAuditEvent(decision));
      return {
        kind: 'blocked',
        reason: 'stale_decision',
        detail:
          'the company policy changed after this proposal was decided, so the customer must confirm the parameters again',
        decision,
      };
    }

    if (decision.outcome === 'review') {
      await this.dependencies.audit.append(policyEvaluatedAuditEvent(decision));
      return { kind: 'blocked', reason: 'policy_review', detail: decision.reason.detail, decision };
    }
    if (decision.outcome === 'deny') {
      await this.dependencies.audit.append(policyEvaluatedAuditEvent(decision));
      return { kind: 'blocked', reason: 'policy_denied', detail: decision.reason.detail, decision };
    }
    if (decision.outcome === 'allow') {
      await this.dependencies.audit.append(policyEvaluatedAuditEvent(decision));
      return { kind: 'no_approval_needed', decision };
    }

    const approval = createApprovalRequest({
      decision,
      proposal: context.proposal,
      serviceCase: { companyId: context.companyId, caseId: context.caseId },
      now: input.now,
      ...(input.requestedBy === undefined ? {} : { requestedBy: input.requestedBy }),
      ...(this.dependencies.validityMinutes === undefined
        ? {}
        : { validityMinutes: this.dependencies.validityMinutes }),
    });

    const existing = await this.dependencies.approvals.findById(input.companyId, approval.approvalId);
    if (existing !== null) {
      await this.dependencies.audit.append(policyEvaluatedAuditEvent(decision, { approvalId: existing.approvalId }));
      if (existing.status === 'pending') {
        const escalation = await this.registry.resolveEscalation({
          companyId: input.companyId,
          decision,
          now: input.now,
          ...(input.region === undefined ? {} : { region: input.region }),
        });
        return { kind: 'approval_required', decision, approval: existing, escalation };
      }
      return { kind: 'already_decided', decision, approval: existing };
    }

    const saved = await this.dependencies.approvals.save(approval);
    await this.dependencies.cases.setStatus({
      companyId: input.companyId,
      caseId: input.caseId,
      status: 'awaiting_approval',
      updatedAt: input.now,
    });
    await this.dependencies.audit.append(policyEvaluatedAuditEvent(decision, { approvalId: saved.approvalId }));

    const escalation = await this.registry.resolveEscalation({
      companyId: input.companyId,
      decision,
      now: input.now,
      ...(input.region === undefined ? {} : { region: input.region }),
    });

    return { kind: 'approval_required', decision, approval: saved, escalation };
  }

  /** Apply an operator's approve or reject decision to a pending approval. */
  async decide(command: DecideApprovalCommand): Promise<ApprovalDecisionOutcome> {
    const approval = await this.dependencies.approvals.findById(command.companyId, command.approvalId);
    if (approval === null) return { kind: 'not_found' };

    const resolved = await this.resolveContext(command.companyId, approval.caseId, command.now);
    if (resolved === null) {
      return {
        kind: 'blocked',
        reason: 'case_not_found',
        detail: 'the approval belongs to a case that is not available to this company',
      };
    }

    const result = decideApproval({
      approval,
      decision: resolved.decision,
      proposal: resolved.context.proposal,
      serviceCase: { companyId: resolved.context.companyId, caseId: resolved.context.caseId },
      operator: command.session.actor,
      operatorRole: command.session.role,
      outcome: command.outcome,
      ...(command.note === undefined ? {} : { note: command.note }),
      now: command.now,
      ...(this.dependencies.validityMinutes === undefined
        ? {}
        : { validityMinutes: this.dependencies.validityMinutes }),
    });

    if (result.kind === 'refused') {
      // A refused approval is not persisted as an operator decision: the record stays
      // pending, and only the audit trail shows the attempt and its safe reasons.
      await this.dependencies.audit.append(
        approvalDecidedAuditEvent({
          approval: result.approval,
          occurredAt: command.now,
          actorId: command.session.actor.actorId,
          refusalCodes: result.refusals.map((refusal) => refusal.code),
        }),
      );
      return result;
    }

    const saved = await this.dependencies.approvals.save(result.approval);
    await this.dependencies.audit.append(
      approvalDecidedAuditEvent({
        approval: saved,
        occurredAt: command.now,
        actorId: command.session.actor.actorId,
        ...(result.kind === 'expired' ? { expired: true } : {}),
        ...('refusals' in result && result.refusals.length > 0
          ? { refusalCodes: result.refusals.map((refusal) => refusal.code) }
          : {}),
      }),
    );

    if (result.kind === 'rejected') {
      // The action will not run; the case needs a person to decide what the customer is
      // told next. The handoff owner may override this transition.
      await this.dependencies.cases.setStatus({
        companyId: command.companyId,
        caseId: approval.caseId,
        status: 'awaiting_operator',
        updatedAt: command.now,
      });
    }

    return result;
  }

  /**
   * Re-validate an approval immediately before its write is dispatched.
   *
   * The execution layer calls this inside the dispatch claim: an approval that has
   * expired, belongs to an older decision, or no longer matches the parameters blocks
   * the write.
   */
  async checkConsumption(input: CheckApprovalInput): Promise<ApprovalConsumptionOutcome> {
    const approval = await this.dependencies.approvals.findById(input.companyId, input.approvalId);
    if (approval === null) return { kind: 'not_found' };

    const resolved = await this.resolveContext(input.companyId, approval.caseId, input.now);
    const proposal = input.proposal ?? resolved?.context.proposal;
    const decision = input.decision ?? resolved?.decision;
    if (resolved === null || proposal === undefined || decision === undefined) return { kind: 'not_found' };

    const check = validateApprovalForConsumption({
      approval,
      decision,
      proposal,
      serviceCase: { companyId: input.companyId, caseId: approval.caseId },
      now: input.now,
      ...(this.dependencies.validityMinutes === undefined
        ? {}
        : { validityMinutes: this.dependencies.validityMinutes }),
    });

    return check.ok
      ? { kind: 'authorised', approval, decision, proposal }
      : { kind: 'blocked', refusals: check.refusals };
  }

  async getApproval(companyId: string, approvalId: string): Promise<Approval | null> {
    return this.dependencies.approvals.findById(companyId, approvalId);
  }

  /** The operator queue view: pending approvals with what an approver needs to decide. */
  async listPending(companyId: string, now: string): Promise<readonly PendingApprovalView[]> {
    const pending = await this.dependencies.approvals.listPending(companyId);
    const views: PendingApprovalView[] = [];

    for (const approval of pending) {
      const resolved = await this.resolveContext(companyId, approval.caseId, now);
      const escalation =
        resolved === null
          ? undefined
          : await this.registry.resolveEscalation({ companyId, decision: resolved.decision, now });

      views.push({
        approvalId: approval.approvalId,
        caseId: approval.caseId,
        proposalId: approval.proposalId,
        decisionId: approval.decisionId,
        ...(resolved === null ? {} : { action: resolved.context.proposal.action }),
        requestedAt: approval.requestedAt,
        expiresAt: approvalDeadline(approval, this.dependencies.validityMinutes),
        approverRole: approval.requirement.approverRole,
        ...(approval.requirement.threshold === undefined
          ? {}
          : {
              thresholdMinor: approval.requirement.threshold.amountMinor,
              currency: approval.requirement.threshold.currency,
            }),
        parametersDigest: approval.parametersDigest,
        ...(resolved?.context.requestSummary === undefined
          ? {}
          : { requestSummary: resolved.context.requestSummary }),
        ...(resolved === null ? {} : { policyVersion: resolved.decision.policy.version }),
        ...(escalation === undefined ? {} : { escalation }),
      });
    }

    return views;
  }

  /**
   * The decision standing behind an approval, re-evaluated when the case store has no
   * recorded decision. A recomputed decision has a different id after a policy change,
   * which makes every downstream binding check fail closed.
   */
  private async resolveContext(companyId: string, caseId: string, now: string): Promise<ResolvedContext | null> {
    const context = await this.dependencies.cases.readApprovalContext({ companyId, caseId });
    if (context === null) return null;

    if (context.recordedDecision !== undefined) {
      return { context, decision: context.recordedDecision };
    }

    const decision = await this.registry.evaluateProposal({ proposal: context.proposal, now });
    return { context, decision };
  }
}

/** Case status the approvals layer moves a case to while a threshold approval is open. */
export const APPROVAL_WAITING_STATUS: ServiceCase['status'] = 'awaiting_approval';

/** Actor kind allowed to approve; used by the routes for a quick, explicit check. */
export const APPROVER_ACTOR_KIND: AuthenticatedActor['kind'] = 'operator';
