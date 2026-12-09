import type {
  ActionProposal,
  Approval,
  AuditEvent,
  AuthenticatedActor,
  PolicyDecision,
  ServiceCase,
} from '@teekirol/shared-types';

/**
 * Ports the approvals API needs from the rest of the platform.
 *
 * The policy rules and the approval lifecycle are implemented in
 * `@teekirol/workflow-engine`; this layer owns the operator-facing use cases and the
 * storage boundaries. Every port is an interface so the routes can be developed and
 * tested against fakes, and so the persistence owner (B) can implement them without
 * this package importing Prisma.
 */

/** Storage for approval records. Lookups are always scoped to one company. */
export interface ApprovalStore {
  findById(companyId: string, approvalId: string): Promise<Approval | null>;
  listPending(companyId: string): Promise<readonly Approval[]>;
  save(approval: Approval): Promise<Approval>;
}

export interface GetCaseInput {
  readonly companyId: string;
  readonly caseId: string;
}

export interface SetCaseStatusInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly status: ServiceCase['status'];
  readonly updatedAt: string;
}

/**
 * The parts of a case the approval use cases need: the confirmed proposal, the policy
 * decision recorded for it, and the case status to move to `awaiting_approval`.
 */
export interface ApprovalCaseStore {
  readApprovalContext(input: GetCaseInput): Promise<ApprovalCaseContext | null>;
  setStatus(input: SetCaseStatusInput): Promise<void>;
}

export interface ApprovalCaseContext {
  readonly companyId: string;
  readonly caseId: string;
  readonly proposal: ActionProposal;
  /** The last policy decision recorded for this proposal, if the case store keeps one. */
  readonly recordedDecision?: PolicyDecision;
  /** A human-readable request summary for the operator queue. */
  readonly requestSummary?: string;
}

/** Append-only audit sink; the shared `AuditRepository` satisfies it. */
export interface ApprovalAuditPort {
  append(event: AuditEvent): Promise<void>;
}

/** An operator's authenticated session. The company comes from here, never from a body. */
export interface OperatorSession {
  readonly actor: AuthenticatedActor;
  /** The role the operator is acting in, checked against the approval requirement. */
  readonly role: string;
}

export interface ApprovalHttpRequest {
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly method: string;
  readonly path: string;
}

/**
 * Resolves the operator behind a request. Company-scoped operator authentication is
 * wired by the integration owner; the default resolver never authenticates anyone, so
 * every protected route answers `401` until a real resolver is supplied.
 */
export interface OperatorSessionResolver {
  resolve(request: ApprovalHttpRequest): Promise<OperatorSession | null>;
}

export class UnresolvedOperatorSession implements OperatorSessionResolver {
  async resolve(): Promise<OperatorSession | null> {
    return null;
  }
}
