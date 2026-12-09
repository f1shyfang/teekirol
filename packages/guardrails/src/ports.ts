import type {
  Channel,
  ChannelAddress,
  CheckedProjection,
  GuardDecision,
  GuardQuoteBinding,
  GuardSanitizedFields,
  GuardSettingsRevision,
  GuardStage,
} from '@teekirol/shared-types';

/**
 * Storage and transaction ports for the guard.
 *
 * These interfaces are the whole persistence surface the guard needs. A local in-memory
 * implementation backs fast tests; the PostgreSQL adapter in `@teekirol/db` implements the
 * same contracts. The rules never live in a store: a store records exact, immutable
 * documents and reports duplicate equality, conflicting reuse and conditional claims.
 *
 * Every method is company-scoped. A store must reject a call naming another company rather
 * than return a row from elsewhere.
 */

export interface GuardClock {
  now(): string;
}

export interface GuardIdSource {
  next(kind: 'decision' | 'projection' | 'logical_request' | 'intent' | 'checkpoint'): string;
}

export type GuardSettingsPublishResult =
  | { readonly kind: 'published'; readonly revision: GuardSettingsRevision }
  /** Another writer won the compare-and-swap; the current revision is unchanged. */
  | { readonly kind: 'conflict'; readonly currentRevision: number | null }
  /** This exact revision is already stored and equal. */
  | { readonly kind: 'duplicate'; readonly revision: GuardSettingsRevision };

export interface GuardSettingsStore {
  /** The active revision, or `null` when the company has never published one. */
  readActive(companyId: string): Promise<GuardSettingsRevision | null>;
  /**
   * Serialize an authority decision against a concurrent publication of this company.
   *
   * A caller that must act under the revision in force — claiming a recorded send intent, for
   * example — calls this before reading it, so a revision published concurrently cannot
   * commit between the read and the decision the read justifies. The local store already
   * serializes transactions; PostgreSQL takes the same per-company lock `publish` takes.
   */
  fence(companyId: string): Promise<void>;
  readRevision(companyId: string, revision: number): Promise<GuardSettingsRevision | null>;
  listRevisions(companyId: string, limit?: number): Promise<readonly GuardSettingsRevision[]>;
  /**
   * Insert one immutable revision and move the active pointer, in one transaction, only
   * when the active revision still equals `expectedRevision`.
   */
  publish(input: {
    readonly revision: GuardSettingsRevision;
    readonly expectedRevision: number | null;
  }): Promise<GuardSettingsPublishResult>;
}

export type GuardDecisionAppendResult =
  | { readonly kind: 'appended' }
  /** The same decision is already stored: an equal replay. */
  | { readonly kind: 'duplicate' }
  /** A different decision already holds this sequence: conflicting reuse. */
  | { readonly kind: 'conflict'; readonly existing: GuardDecision };

export interface GuardDecisionQuery {
  readonly caseId?: string;
  readonly stage?: GuardStage;
  readonly limit?: number;
  /** Opaque, stable cursor returned by a previous page. */
  readonly cursor?: string;
}

export interface GuardDecisionPage {
  readonly decisions: readonly GuardDecision[];
  readonly nextCursor?: string;
}

export interface GuardDecisionStore {
  append(decision: GuardDecision): Promise<GuardDecisionAppendResult>;
  find(
    companyId: string,
    logicalRequestId: string,
    stage: GuardStage,
    evaluationSequence: number,
  ): Promise<GuardDecision | null>;
  /** The recorded decision a checkpoint or intent points at; never inferred from an id alone. */
  findById(companyId: string, decisionId: string): Promise<GuardDecision | null>;
  latest(companyId: string, logicalRequestId: string, stage: GuardStage): Promise<GuardDecision | null>;
  list(companyId: string, query?: GuardDecisionQuery): Promise<GuardDecisionPage>;
}

/** A sanitized inbound checkpoint. The fields are already checked and redacted. */
export interface GuardInboxCheckpointInput {
  readonly checkpointId: string;
  readonly companyId: string;
  readonly logicalRequestId: string;
  readonly channel: Channel;
  /** Opaque internal delivery reference, not a provider address. */
  readonly deliveryRef: string;
  readonly messageId?: string;
  readonly settingsRevision: number;
  readonly decisionId: string;
  readonly fields: GuardSanitizedFields;
  readonly bindingDigest: string;
  readonly createdAt: string;
}

export type GuardInboxPutResult =
  | { readonly kind: 'stored' }
  | { readonly kind: 'duplicate' }
  | { readonly kind: 'conflict'; readonly existing: GuardInboxCheckpointInput };

export interface GuardInboxStore {
  put(input: GuardInboxCheckpointInput): Promise<GuardInboxPutResult>;
  find(companyId: string, channel: Channel, deliveryRef: string): Promise<GuardInboxCheckpointInput | null>;
  findByLogicalRequest(companyId: string, logicalRequestId: string): Promise<GuardInboxCheckpointInput | null>;
}

export type GuardIntentStatus = 'pending' | 'claimed' | 'sent' | 'failed';

/** An exact sanitized send intent. Routing material stays in this restricted record. */
export interface GuardOutboxIntentInput {
  readonly intentId: string;
  readonly companyId: string;
  readonly logicalRequestId: string;
  readonly channel: Channel;
  readonly recipient: ChannelAddress;
  readonly settingsRevision: number;
  readonly decisionId: string;
  readonly fields: GuardSanitizedFields;
  readonly bindingDigest: string;
  readonly createdAt: string;
}

export type GuardOutboxPutResult =
  | { readonly kind: 'stored' }
  | { readonly kind: 'duplicate' }
  | { readonly kind: 'conflict'; readonly existing: GuardOutboxIntentInput };

export type GuardIntentRecord = GuardOutboxIntentInput & {
  readonly status: GuardIntentStatus;
  readonly claimToken?: string;
  readonly claimExpiresAt?: string;
  readonly claimedAt?: string;
};

export type GuardIntentClaimResult =
  | { readonly kind: 'claimed'; readonly intent: GuardIntentRecord }
  | { readonly kind: 'already_claimed'; readonly intent: GuardIntentRecord }
  | { readonly kind: 'not_found' };

export interface GuardOutboxStore {
  put(input: GuardOutboxIntentInput): Promise<GuardOutboxPutResult>;
  find(companyId: string, logicalRequestId: string): Promise<GuardIntentRecord | null>;
  /**
   * Conditional claim: only a pending intent can be won.
   *
   * The transition is exactly `pending -> claimed`, as one conditional update, so a second
   * attempt loses the race. A claimed intent stays fenced after its lease expires as well: a
   * provider may already hold the effect, so an expired claim is read for lookup and operator
   * reconciliation, never reclaimed for a resend.
   */
  claim(input: {
    readonly companyId: string;
    readonly logicalRequestId: string;
    readonly claimToken: string;
    readonly claimedAt: string;
    readonly leaseExpiresAt: string;
  }): Promise<GuardIntentClaimResult>;
}

/** One recorded candidate for a stable delivery/effect scope. */
export interface GuardFingerprintRow {
  readonly logicalRequestId: string;
  readonly stage: GuardStage;
  readonly evaluationSequence: number;
  readonly keyVersion: string;
  readonly expiresAt: string;
  /** Keyed digest of the recorded candidate; compared, never part of the key. */
  readonly candidate: string;
}

export type GuardFingerprintClaim =
  /** No live row for this scope; this candidate is now the recorded one. */
  | { readonly kind: 'new' }
  /** The same scope already holds this exact candidate: an equal replay. */
  | { readonly kind: 'equal'; readonly row: GuardFingerprintRow }
  /** The same scope holds different content for another logical request. */
  | { readonly kind: 'conflict'; readonly row: GuardFingerprintRow };

export interface GuardFingerprintStore {
  /**
   * Compare and claim the single candidate for `(company, scope)`.
   *
   * The row is identified by the stable logical scope — never by the candidate content — so
   * the same delivery resubmitted with different text hits the same row and is reported as a
   * conflict rather than creating a second, non-conflicting key. An expired row is replaced,
   * so retention bounds the comparison window.
   */
  claim(input: {
    readonly companyId: string;
    readonly scope: string;
    /** Keyed digest of this candidate. */
    readonly candidate: string;
    readonly keyVersion: string;
    readonly logicalRequestId: string;
    readonly stage: GuardStage;
    readonly evaluationSequence: number;
    readonly expiresAt: string;
    /** The instant the claim is made; an expired row may be replaced. */
    readonly now: string;
  }): Promise<GuardFingerprintClaim>;
  find(companyId: string, scope: string): Promise<GuardFingerprintRow | null>;
}

export type GuardQuotePutResult =
  | { readonly kind: 'stored' }
  | { readonly kind: 'duplicate' }
  | { readonly kind: 'conflict'; readonly existing: GuardQuoteBinding };

export interface GuardQuoteBindingStore {
  put(binding: GuardQuoteBinding): Promise<GuardQuotePutResult>;
  find(companyId: string, proposalId: string): Promise<GuardQuoteBinding | null>;
}

/** Everything readable and writable inside one guard transaction. */
export interface GuardScope {
  readonly settings: GuardSettingsStore;
  readonly decisions: GuardDecisionStore;
  readonly inbox: GuardInboxStore;
  readonly outbox: GuardOutboxStore;
  readonly fingerprints: GuardFingerprintStore;
  readonly quotes: GuardQuoteBindingStore;
}

/** Run `work` in one company-scoped transaction: commit on return, roll back on throw. */
export interface GuardUnitOfWork {
  transaction<T>(companyId: string, work: (scope: GuardScope) => Promise<T>): Promise<T>;
}

/**
 * A checked projection that a later stage may retrieve. It is produced only after the
 * decision committed in the same transaction, and is verified against the stored binding
 * before any effect.
 */
export interface GuardProjectionRecord {
  readonly projection: CheckedProjection;
}
