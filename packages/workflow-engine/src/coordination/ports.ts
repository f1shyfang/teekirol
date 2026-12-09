/**
 * Ports the coordinator needs from outside its own package.
 *
 * Everything here is deliberately narrow. A specialist sees one task projection, the
 * directory resolves a reference to a destination inside the dispatch, and the transport
 * is the only component that performs an external effect. The coordinator itself opens
 * no socket and holds no credentials.
 */
import type {
  CoordinationRun,
  CoordinationScope,
  CoordinationStore,
  CoordinationTask,
  OutreachAnswer,
  OutreachConsentTerms,
  OutreachEvidence,
} from '@teekirol/shared-types';

export type {
  OutreachDestination,
  OutreachDirectoryPort,
  OutreachLookupResult,
  OutreachSendReceipt,
  OutreachSendRequest,
  OutreachTransportPort,
  TrustedOutreachCallback,
} from '@teekirol/shared-types';

/** Wall clock, injected so expiry, leases and deadlines are testable. */
export interface CoordinationClock {
  /** RFC 3339 timestamp with an explicit offset. */
  now(): string;
}

/** Identifier source for run, task, intent, evidence, publication and audit ids. */
export interface CoordinationIdSource {
  uuid(): string;
}

/** The store the coordinator dispatches against. */
export type CoordinationStorePort = CoordinationStore;

/** The transaction scope the coordinator reads and writes through. */
export type CoordinationScopePort = CoordinationScope;

/** The outreach policy in force: a deterministic allow/deny plus the release it names. */
export interface OutreachPolicyPort {
  current(input: { readonly companyId: string; readonly purpose: string }): Promise<{
    readonly policyVersion: string;
    readonly outcome: 'allow' | 'deny';
    readonly reason: string;
    /** False when the fixture feature flag is off; no new work may start. */
    readonly enabled: boolean;
  }>;
}

/** The current verified principal for a case session binding. */
export interface OutreachAuthorityPort {
  current(input: {
    readonly companyId: string;
    readonly caseId: string;
    readonly actorId: string;
    /** The one-way binding of the case session. Never a session id or a bearer. */
    readonly sessionBinding: string;
    readonly verificationId: string;
    readonly now: string;
  }): Promise<{ readonly kind: 'verified' } | { readonly kind: 'not_verified'; readonly reason: string }>;
}

/** The least-privilege projection the outreach specialist may read. */
export interface OutreachTaskProjection {
  readonly companyId: string;
  readonly caseId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly stepKey: string;
  readonly capability: 'outreach.send';
  readonly subject: string;
  readonly question: string;
  readonly questionId: string;
  readonly questionVersion: string;
  readonly directoryId: string;
  readonly directoryVersion: string;
  readonly merchantRef: string;
  readonly merchantDisplayName: string;
  readonly merchantPrincipalRef: string;
  readonly destinationRef: string;
  readonly consentDigest: string;
  readonly attemptsRemaining: number;
  readonly expiresAt: string;
}

/**
 * The outreach specialist. It may only approve the request it was handed or refuse it;
 * it cannot change the recipient, the text, the expiry or the send key, and it has no
 * directory, no credentials and no customer transcript.
 */
export interface OutreachSpecialistPort {
  requestSend(projection: OutreachTaskProjection): Promise<
    { readonly kind: 'approved' } | { readonly kind: 'refused'; readonly reason: string }
  >;
}

/** The least-privilege projection the evidence specialist may read. */
export interface EvidenceTaskProjection {
  readonly companyId: string;
  readonly caseId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly stepKey: string;
  readonly capability: 'evidence.interpret';
  readonly evidenceId: string;
  readonly answer: OutreachAnswer;
  readonly directoryVersion: string;
  readonly merchantRef: string;
  readonly receivedAt: string;
  readonly expiresAt: string;
}

/**
 * The evidence specialist. It maps the normalized reply onto the allowed answer values
 * or reports ambiguity. It cannot send, approve, call back or mutate the case.
 */
export interface EvidenceSpecialistPort {
  interpret(projection: EvidenceTaskProjection): Promise<
    { readonly kind: 'answer'; readonly answer: OutreachAnswer } | { readonly kind: 'ambiguous'; readonly reason: string }
  >;
}

/** A coordinator-wide view of one run for status projection. */
export interface CoordinationRunSnapshot {
  readonly run: CoordinationRun;
  readonly tasks: readonly CoordinationTask[];
  readonly evidence: readonly OutreachEvidence[];
  readonly terms: OutreachConsentTerms;
}
