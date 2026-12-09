import type {
  Channel,
  ChannelAddress,
  CheckedProjection,
  GuardDecision,
  GuardInboundDeliveryFacts,
  GuardOutboxFields,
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
  /**
   * The stable delivery facts the admission was taken for: the trusted sender, the declared
   * route, the declared attachments, the consent the delivery asserts and the references it
   * carries.
   *
   * They are restricted routing metadata, not customer content: they are never part of the
   * decision, an audit event, an operator page or a model context, and they deliberately do not
   * live in `fields`, because that document is the customer's payload. The record is what a
   * retry resumes from, so the second attempt acts on the routing the first attempt was
   * admitted for instead of a fresh copy of the callback. Absent means the checkpoint was
   * written before the facts were bound, which a retry that presents facts can never verify.
   */
  readonly deliveryFacts?: GuardInboundDeliveryFacts;
  readonly createdAt: string;
}

export type GuardInboxPutResult =
  | { readonly kind: 'stored' }
  | { readonly kind: 'duplicate' }
  | { readonly kind: 'conflict'; readonly existing: GuardInboxCheckpointInput };

/**
 * The intake disposition of one sanitized checkpoint.
 *
 * `pending` means the checkpoint exists but the downstream work it authorises has not been
 * recorded as finished, so an ordinary retry resumes it. `completed` means exactly one
 * attempt recorded that the work is done, so a retry answers from the durable outcome instead
 * of running it again.
 */
export type GuardIntakeStatus = 'pending' | 'completed';

/** A stored checkpoint together with its fenced intake disposition. */
export type GuardIntakeRecord = GuardInboxCheckpointInput & {
  readonly status: GuardIntakeStatus;
  readonly completedAt?: string;
  /** Derived from the stable downstream reference; stored instead of the reference itself. */
  readonly completionToken?: string;
};

export type GuardIntakeCompleteResult =
  | { readonly kind: 'completed'; readonly record: GuardIntakeRecord }
  /** Another attempt already completed this intake; the first completion stands. */
  | { readonly kind: 'already_completed'; readonly record: GuardIntakeRecord }
  | { readonly kind: 'not_found' };

export interface GuardInboxStore {
  put(input: GuardInboxCheckpointInput): Promise<GuardInboxPutResult>;
  find(companyId: string, channel: Channel, deliveryRef: string): Promise<GuardIntakeRecord | null>;
  findByLogicalRequest(companyId: string, logicalRequestId: string): Promise<GuardIntakeRecord | null>;
  /**
   * Fenced completion: only a `pending` checkpoint can be completed.
   *
   * The transition is one conditional update, so two attempts racing to finish the same
   * delivery produce exactly one `completed` and one `already_completed`. A completed
   * checkpoint is terminal: it is never returned to `pending`, so ordinary retries cannot
   * re-run work whose outcome is already recorded.
   *
   * The record replaces a second transaction, so a caller that must finish local work and the
   * intake together co-locates them; a caller whose local work lives in another store keeps
   * that handler idempotent for the same stable delivery identity.
   */
  complete(input: {
    readonly companyId: string;
    readonly channel: Channel;
    readonly deliveryRef: string;
    readonly completionToken: string;
    readonly completedAt: string;
  }): Promise<GuardIntakeCompleteResult>;
}

export type GuardIntentStatus = 'pending' | 'claimed' | 'sent' | 'failed';

/**
 * An exact sanitized send intent. Routing material stays in this restricted record.
 *
 * `fields` is the restricted outbox document: the admitted sanitized projection plus, when the
 * transport needs it, the exact provider routing the effect is dispatched with (see
 * `GuardOutboxFields`). The routing is bounded, typed and channel-discriminated, it takes part in
 * the keyed candidate and in the stored digest, and it is never part of a decision, an audit
 * event, an operator page or a model context. An intent written before the member existed carries
 * no routing, and a channel that needs one refuses to dispatch it rather than resolving the route
 * again.
 */
export interface GuardOutboxIntentInput {
  readonly intentId: string;
  readonly companyId: string;
  readonly logicalRequestId: string;
  readonly channel: Channel;
  readonly recipient: ChannelAddress;
  readonly settingsRevision: number;
  readonly decisionId: string;
  readonly fields: GuardOutboxFields;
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

/** The definitive provider outcomes a dispatch attempt may record against its own claim. */
export type GuardIntentOutcome = 'sent' | 'failed';

export type GuardIntentSettleResult =
  | { readonly kind: 'settled'; readonly intent: GuardIntentRecord }
  /**
   * The recorded claim is not the one this attempt holds — an earlier attempt's claim, or a
   * scope that was already settled — so nothing was overwritten.
   */
  | { readonly kind: 'fenced'; readonly intent: GuardIntentRecord }
  | { readonly kind: 'not_found' };

export interface GuardOutboxQuery {
  readonly channel?: Channel;
  readonly status?: GuardIntentStatus;
  readonly limit?: number;
}

export interface GuardOutboxStore {
  put(input: GuardOutboxIntentInput): Promise<GuardOutboxPutResult>;
  find(companyId: string, logicalRequestId: string): Promise<GuardIntentRecord | null>;
  /**
   * Tenant-scoped listing of recorded intents, for the operator lookup that follows an
   * unknown send outcome. Routing material and projected fields are part of the record this
   * returns to a caller inside the guard's own transaction; a caller that exposes it to an
   * operator must project the safe references only.
   */
  list(companyId: string, query?: GuardOutboxQuery): Promise<readonly GuardIntentRecord[]>;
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
  /**
   * Record the definitive provider outcome of the attempt that holds the claim.
   *
   * The write is fenced by the exact claim token the dispatch attempt was granted, so an
   * outcome can only ever be attributed to the attempt that produced it: a stale lease, a
   * second attempt or a settled scope is reported as `fenced` and left as it was. A claimed
   * intent with no recorded outcome therefore means the provider's answer is genuinely unknown,
   * while an intent recorded as `sent` or `failed` is a definitive result and is never listed
   * as an unknown one.
   */
  settle(input: {
    readonly companyId: string;
    readonly logicalRequestId: string;
    readonly claimToken: string;
    readonly status: GuardIntentOutcome;
  }): Promise<GuardIntentSettleResult>;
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

/** The two identifier spaces a prior content-derived projection could have reached. */
export type GuardIdAliasKind = 'logical_request' | 'decision';

/**
 * Stable outward aliases for prior identifiers.
 *
 * A guard decision written before this change could have a logical request — and therefore a
 * decision identifier — derived from text. The stored row keeps its identifiers so every
 * internal association and every historic ledger entry stays intact, and this port supplies the
 * independently generated reference a reader sees instead. A stored identifier with no mapping
 * is its own public identifier, which is the case for everything written since.
 *
 * Both lookups are company-scoped: a mapping never resolves across tenants.
 */
export interface GuardIdAliasStore {
  publicIds(
    companyId: string,
    kind: GuardIdAliasKind,
    storedIds: readonly string[],
  ): Promise<ReadonlyMap<string, string>>;
  storedIds(
    companyId: string,
    kind: GuardIdAliasKind,
    publicIds: readonly string[],
  ): Promise<ReadonlyMap<string, string>>;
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
  readonly aliases: GuardIdAliasStore;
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
