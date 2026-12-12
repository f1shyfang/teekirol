import {
  GUARD_DETECTOR_RELEASE,
  LEGACY_GUARD_RULESET_RELEASES,
  checkedProjectionSchema,
  guardSanitizedFieldsOf,
  type ActionKind,
  type Channel,
  type ChannelAddress,
  type CheckedProjection,
  type GuardDecision,
  type GuardDirection,
  type GuardInboundDeliveryFacts,
  type GuardOutboxFields,
  type GuardOutboundProviderRouting,
  type GuardReasonCode,
  type GuardSanitizedFields,
  type GuardStage,
  type GuardTemplateRef,
} from '@teekirol/shared-types';

import {
  keyedDigest,
  outboxBindingDigest,
  replayFingerprint,
  type GuardFingerprintKey,
  type ReplayCandidate,
} from './binding.js';
import {
  checkQuoteBinding,
  checkStoredQuoteBinding,
  evaluateBookingChange,
  type BookingGuardInput,
  type BookingGuardResult,
} from './booking.js';
import { evaluateChallengeUse, type ChallengeUseOutcome } from './challenge.js';
import {
  contentPreflightBreach,
  evaluateProjectionPolicy,
  type ContentEndpointLimits,
  type ContentPolicyInput,
  type ContentProjectionField,
} from './content.js';
import { containsConfiguredProof } from './detectors.js';
import { buildGuardDecision, type GuardActorRef } from './decision.js';
import { deterministicGuardId } from './ids.js';
import type {
  GuardClock,
  GuardIdSource,
  GuardIntentOutcome,
  GuardIntentRecord,
  GuardIntentSettleResult,
  GuardIntentStatus,
  GuardIntakeCompleteResult,
  GuardIntakeRecord,
  GuardIntakeStatus,
  GuardOutboxQuery,
  GuardScope,
  GuardUnitOfWork,
} from './ports.js';
import { resolveGuardSettings, type ResolvedGuardSettings } from './settings.js';

/**
 * The guard decision service.
 *
 * Every method opens one company-scoped transaction and commits the decision together with
 * whatever it permits: a sanitized inbox checkpoint, a send intent, or the authoritative
 * quote binding.
 *
 * The sequencing rule is that all preconditions are settled *before* the disposition is
 * appended. A missing fingerprint key, an already-occupied delivery scope or a stored quote
 * binding that disagrees with this evaluation therefore produces exactly one decision — the
 * block that describes the refusal — instead of an admitted decision followed by a second
 * correction row committed beside it. A storage fault after the append throws, which rolls
 * the transaction back, so there is either one disposition with its effect or no durable
 * state at all.
 *
 * Replay is explicit. The fingerprint is keyed by the stable delivery/effect scope, not by
 * the candidate content, so the same scope carrying different content is a conflict instead
 * of a fresh key. An equal replay returns the recorded disposition; a conflicting reuse
 * appends a block at the next sequence and links it to the original decision, and never
 * replaces the original row.
 */

export class GuardUnavailableError extends Error {
  constructor(readonly reason: 'settings_unavailable' | 'decision_unavailable') {
    super(`guard storage is unavailable: ${reason}`);
    this.name = 'GuardUnavailableError';
  }
}

/**
 * A prior content-derived decision has no outward alias.
 *
 * The read projection fails closed on this rather than serving the stored identifier: an affected
 * row's stored decision id and logical request were derived from text, and the one-time backfill
 * maps every such row that existed when it ran. Reaching this error means a legacy-shaped row was
 * recorded afterwards, which is a defect to fix — never a reason to publish the stored value.
 */
export class GuardIdentifierAliasMissingError extends Error {
  constructor() {
    super('guard_identifier_alias_missing');
    this.name = 'GuardIdentifierAliasMissingError';
  }
}

export class GuardKeyRequiredError extends Error {
  constructor() {
    super('a fingerprint key is required to bind content for this stage');
    this.name = 'GuardKeyRequiredError';
  }
}

/** A concurrent writer took the same sequence or effect scope; the transaction rolled back. */
export class GuardConflictError extends Error {
  constructor(readonly reason: 'sequence_conflict' | 'effect_conflict') {
    super(`the guard transaction lost a race: ${reason}`);
    this.name = 'GuardConflictError';
  }
}

export interface ContentEffects {
  readonly fingerprint?: {
    /**
     * The stable logical scope of this one candidate, for example the authenticated delivery
     * reference of an inbound message. One candidate per scope; the keyed digest of the
     * content is compared, never part of the key.
     */
    readonly scope: string;
    readonly key: GuardFingerprintKey;
    readonly expiresAt: string;
  };
  readonly inbox?: {
    readonly channel: Channel;
    readonly deliveryRef: string;
    readonly messageId?: string;
    /** The authenticated endpoint the delivery arrived on, bound with the candidate. */
    readonly endpointRef?: string;
  };
  readonly outbox?: {
    readonly channel: Channel;
    readonly recipient: ChannelAddress;
    /** The authenticated endpoint the send leaves through, bound with the candidate. */
    readonly endpointRef?: string;
    /**
     * The exact restricted provider route this effect is dispatched with, when the transport
     * needs one. It is part of the keyed candidate and of the stored intent digest, and it is
     * handed back with the won claim, so the transport never resolves the route again. It is
     * restricted routing material: it never enters the decision, the projection, an audit event
     * or a detector input.
     */
    readonly providerRouting?: GuardOutboundProviderRouting;
  };
}

export interface ContentRecordRequest {
  readonly companyId: string;
  readonly logicalRequestId: string;
  readonly stage: GuardStage;
  readonly direction: GuardDirection;
  readonly channel?: Channel;
  readonly actor: GuardActorRef;
  readonly evaluationSequence?: number;
  readonly caseId?: string;
  readonly messageId?: string;
  readonly previousDecisionId?: string;
  readonly businessDecisionId?: string;
  readonly text: string;
  readonly subject?: string;
  /** Size of the complete submitted body when `text` is only its admitted projection. */
  readonly measuredCodeUnits?: number;
  /** Size of the complete subject before the channel's own header cap. */
  readonly subjectCodeUnits?: number;
  readonly smsSegments?: number;
  readonly measureSegments?: (text: string) => number;
  readonly envelopeBytes?: number;
  readonly attachments?: readonly string[];
  readonly structuredNames?: readonly string[];
  readonly configuredProofs?: readonly string[];
  readonly protectedTerms?: readonly string[];
  readonly endpointLimits?: ContentEndpointLimits;
  /**
   * The approved template identity and revision the rendered text belongs to. It is decided
   * with the text, stored with the sanitized projection and returned with the claim, so the
   * transport sends the approved rendering rather than a template the caller names later.
   */
  readonly template?: GuardTemplateRef;
  /**
   * Every other value the effect delivers — a next-step summary, a record label, an external
   * reference, a template id — decided with the body in this same evaluation.
   *
   * They take part in the keyed candidate and in the stored sanitized projection, so a
   * resubmission that changes one of them is a conflicting reuse, and the transport receives
   * the value the decision took instead of resolving the field again.
   */
  readonly projectionFields?: readonly ContentProjectionField[];
  /**
   * The stable delivery facts of an authenticated inbound item: its trusted sender, declared
   * route, declared attachments, asserted consent and carried references.
   *
   * They take part in the keyed candidate and are stored in the restricted checkpoint, so a
   * retry that presents the same event and text under a different sender or route is a
   * conflicting reuse rather than a fresh delivery, and the retry resumes the routing the first
   * attempt was admitted for. They never enter the decision, the projection or an audit event.
   */
  readonly deliveryFacts?: GuardInboundDeliveryFacts;
  readonly effects?: ContentEffects;
}

/**
 * The admission discipline a caller asks for at one intake decision.
 *
 * `api_owned_intake` is the owned API's own discipline, and only the scoped web chat gate claims
 * it: an inbound web chat intake that writes this delivery's checkpoint and no send intent. An
 * accepted submission is recorded exactly as every other path records it — the same decision, the
 * same stable identifiers, the same keyed binding and the same checkpoint — but a refusal costs
 * less. The actual projection is decided before any keyed binding is computed, so a submission the
 * policy blocks is one bounded refusal at the next sequence of this logical request: no fingerprint
 * is claimed, no checkpoint and no send intent is written, and sequence 1 — the delivery's own
 * admission — stays unspent for content the policy has not refused. A configuration that cannot be
 * read is a retryable guard fault under this discipline rather than a block, so the caller's
 * transaction rolls back without consuming that admission.
 *
 * A caller that passes nothing keeps the legacy discipline exactly, for the same request.
 */
export type ContentAdmissionMode = 'api_owned_intake';

export interface GuardEvaluation {
  readonly decision: GuardDecision;
  readonly replayed: boolean;
  readonly fields?: GuardSanitizedFields;
  readonly projection?: CheckedProjection;
  readonly checkpointId?: string;
  readonly intentId?: string;
  /**
   * The intake disposition of the checkpoint this evaluation committed or replayed.
   *
   * `pending` means an ordinary retry has to finish the downstream work; `completed` means a
   * previous attempt already recorded it and the retry answers from that outcome. Absent when
   * the evaluation wrote no checkpoint at all.
   */
  readonly intakeStatus?: GuardIntakeStatus;
  /**
   * The downstream message identity the admitted checkpoint recorded, when the channel named
   * one.
   *
   * It is the durable handoff's identity: a retry builds the same downstream message from the
   * checkpoint and hands that same identity to whatever consumes it, so a repeated attempt
   * cannot fork the item into a second message. Absent when the candidate wrote no checkpoint,
   * or when the checkpoint predates the recorded identity.
   */
  readonly messageId?: string;
  /**
   * The stable delivery facts the admitted checkpoint holds: the routing an inbound retry
   * resumes instead of building it from its own copy of the callback.
   *
   * They come from the restricted checkpoint, never from the decision, and are absent when the
   * candidate wrote no checkpoint or when the checkpoint predates the binding.
   */
  readonly deliveryFacts?: GuardInboundDeliveryFacts;
}

/**
 * A value that is being materialized again for a reader.
 *
 * The slot is named by scope metadata only — the company, the field and the revision — and the
 * restricted keyed fingerprint is what proves that *this* value is the one already recorded for
 * the slot. A read therefore never derives an audited identifier from the text, and a value
 * that has legitimately changed takes the next free sequence at the same content-free slot
 * instead of a second identifier or a refusal.
 */
export interface MaterializedContentRequest
  extends Omit<ContentRecordRequest, 'evaluationSequence' | 'effects'> {
  /**
   * The content-free scope of the field being read. One slot per scope; the keyed digest of
   * the candidate decides whether a sequence is replayed or a new one is taken.
   */
  readonly fingerprint: {
    readonly scope: string;
    readonly key: GuardFingerprintKey;
    readonly expiresAt: string;
  };
}

/**
 * Complete the intake of one admitted delivery.
 *
 * `completionRef` names the downstream work that finished, for example the canonical message
 * it produced. It is hashed into the stored completion token, so the reference itself never
 * becomes a stored value.
 */
export interface IntakeCompleteRequest {
  readonly companyId: string;
  readonly channel: Channel;
  readonly deliveryRef: string;
  readonly completionRef: string;
  readonly completedAt?: string;
}

/**
 * Bind one authenticated inbound delivery to the exact original it presents.
 *
 * `witness` is the restricted keyed digest of that original, computed by the caller from its
 * own records; the service compares it against the single live row for `scope` and returns what
 * the comparison found together with the sanitized checkpoint the delivery may already have.
 * Nothing content-bearing is passed, compared or written.
 */
export interface InboundDeliveryBindingRequest {
  readonly companyId: string;
  readonly channel: Channel;
  /** The same opaque delivery reference the admission writes. */
  readonly deliveryRef: string;
  /** The intake's own logical request, so the witness and the checkpoint name one delivery. */
  readonly logicalRequestId: string;
  readonly witness: {
    readonly scope: string;
    readonly candidate: string;
    readonly keyVersion: string;
    readonly expiresAt: string;
    readonly now: string;
  };
}

export interface InboundDeliveryBinding {
  /**
   * What the restricted comparison found: the first record of this original, the recorded one,
   * a different original under the same delivery identity, or no live same-version record for
   * a checkpoint that already exists.
   */
  readonly witness: 'new' | 'equal' | 'conflict' | 'unproven';
  /** The sanitized checkpoint of this delivery, or `null` when nothing was admitted here. */
  readonly checkpoint: GuardIntakeRecord | null;
}

/** One recorded dispatch attempt whose provider outcome is not known. */
export interface ParkedDispatch {
  readonly intentId: string;
  readonly logicalRequestId: string;
  readonly channel: Channel;
  readonly status: GuardIntentStatus;
  readonly settingsRevision: number;
  readonly decisionId: string;
  readonly claimedAt?: string;
  readonly claimExpiresAt?: string;
  /** Always true: the attempt is parked for lookup, never for a resend. */
  readonly needsReview: true;
  /**
   * Which kind of unknown this is: `unknown_outcome` while the attempt's lease is still live,
   * `claim_expired` once it has run out. Neither is a definitive result, and an expired claim is
   * still never reclaimed for a resend.
   */
  readonly reason: 'unknown_outcome' | 'claim_expired';
  /**
   * What the dispatch record holds. `claim_only` means the durable record is the granted claim:
   * no provider result has been written back against it, so this row must not be read as a
   * confirmed send or a confirmed failure. A definitive result is settled against the same
   * claim token and then leaves this list instead of being relabelled here.
   */
  readonly settlement: 'claim_only';
}

export interface BookingRecordRequest extends BookingGuardInput {
  readonly logicalRequestId: string;
  readonly actor: GuardActorRef;
  readonly evaluationSequence?: number;
  readonly stage?: GuardStage;
  readonly channel?: Channel;
  readonly operationId?: string;
  readonly previousDecisionId?: string;
  readonly businessDecisionId?: string;
}

export interface BookingEvaluation extends GuardEvaluation {
  readonly result: BookingGuardResult;
}

export interface ChallengeRecordRequest {
  readonly companyId: string;
  readonly logicalRequestId: string;
  readonly actor: GuardActorRef;
  readonly verificationId?: string;
  readonly channel?: Channel;
  readonly evaluationSequence?: number;
  readonly previousDecisionId?: string;
  readonly use: Parameters<typeof evaluateChallengeUse>[0];
}

export interface ChallengeEvaluation extends GuardEvaluation {
  readonly use: ChallengeUseOutcome;
}

export interface RefusalRecordRequest {
  readonly companyId: string;
  readonly logicalRequestId: string;
  readonly stage: GuardStage;
  readonly direction?: GuardDirection;
  readonly channel?: Channel;
  readonly actor: GuardActorRef;
  readonly reason: GuardReasonCode;
  readonly caseId?: string;
  readonly messageId?: string;
  readonly previousDecisionId?: string;
  readonly businessDecisionId?: string;
  readonly evaluationSequence?: number;
  readonly checkedRules?: readonly GuardReasonCode[];
  readonly occurredAt?: string;
}

/**
 * The linkage of one admitted pre-case intake to the case and message it became.
 *
 * An intake decision is written before the case exists, so it cannot name either. When the
 * message is attached to its real case, this request records that association as a second,
 * append-only decision for the *same trusted tenant* and the exact case and message, with the
 * original intake decision as its prior link. It decides no content: the outcome it carries is
 * the one the intake decision recorded, so attaching a message never manufactures an approval
 * that was not taken, and the original event is left exactly as it was.
 */
export interface AttachmentRecordRequest {
  readonly companyId: string;
  readonly caseId: string;
  readonly messageId: string;
  /** The recorded intake decision that admitted the message before the case existed. */
  readonly intakeDecisionId: string;
  readonly at: string;
  /**
   * The scoped delivery the admitting decision was taken for, when the caller can prove it.
   *
   * A channel computes this from the session it authenticated and the client delivery it
   * accepted — never from a field of the submitted message — so it names the delivery the
   * admission itself wrote. It is only consulted for a checkpoint and decision written before
   * message ids were recorded, and it has to agree with the cited rows on every part.
   */
  readonly legacyDelivery?: AttachmentDeliveryReference;
}

/**
 * The scoped delivery of one admitting intake decision.
 *
 * Every field is derived by the channel from its own authenticated record: the channel and the
 * delivery reference the admission wrote, the logical request the decision was recorded under,
 * and the contract message id that delivery produces.
 */
export interface AttachmentDeliveryReference {
  readonly channel: Channel;
  readonly deliveryRef: string;
  readonly logicalRequestId: string;
  readonly messageId: string;
}

export interface AttachmentEvaluation {
  readonly decision: GuardDecision;
  /** False when this exact linkage was already recorded: the ledger keeps one event. */
  readonly created: boolean;
}

export interface ClaimIntentRequest {
  readonly companyId: string;
  readonly logicalRequestId: string;
  readonly claimToken: string;
  readonly claimedAt: string;
  readonly leaseExpiresAt: string;
  /** The same key the intent was bound with; without it the binding cannot be verified. */
  readonly key?: GuardFingerprintKey;
}

export type ClaimIntentResult =
  | {
      readonly kind: 'winner';
      readonly intent: GuardIntentRecord;
      /** The `effect_claim` decision that admitted this attempt, recorded with the lease. */
      readonly decisionId: string;
    }
  | { readonly kind: 'already_claimed'; readonly intent: GuardIntentRecord }
  | { readonly kind: 'not_found' }
  /**
   * The intent exists but this attempt is fenced: the binding, the cited decision or the
   * active revision no longer matches it. Nothing was sent, and the caller re-evaluates or
   * refuses instead of resending.
   */
  | { readonly kind: 'fenced'; readonly reason: GuardReasonCode };

/**
 * Record the definitive provider outcome of the dispatch attempt that holds the claim.
 *
 * The claim token is the whole authority: an outcome is only written for the attempt that was
 * granted it, so a stale lease or a second attempt cannot relabel another attempt's dispatch.
 */
export interface SettleIntentRequest {
  readonly companyId: string;
  readonly logicalRequestId: string;
  readonly claimToken: string;
  readonly status: GuardIntentOutcome;
}

/**
 * The opaque, company-scoped request id the reachability probe reads.
 *
 * It exists so the probe is a bounded ledger read for one deterministic scope: two companies
 * probe different ids, nothing is written, and no candidate, message or case is named.
 */
function probeScope(companyId: string): string {
  return deterministicGuardId('guard-permit-probe', [companyId]);
}

/**
 * The keyed-fingerprint scope of one sequence inside a content-free slot.
 *
 * A materialized field keeps one slot per field and revision, and each distinct value it has
 * held takes the next sequence. Suffixing the sequence keeps one comparable candidate per
 * slot without ever naming the value: the stored scope is derived from the field, the revision
 * and a counter.
 */
function slotScope(scope: string, sequence: number): string {
  return `${scope}:${sequence}`;
}

export interface GuardServiceDependencies {
  readonly store: GuardUnitOfWork;
  readonly clock: GuardClock;
  readonly ids: GuardIdSource;
}

const MAX_SEQUENCE = 1_000_000;

/** Two recorded rule lists agree only when they name the same codes in the same order. */
function sameCodes(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((code, index) => code === right[index]);
}

interface BlockInput {
  readonly companyId: string;
  readonly logicalRequestId: string;
  readonly evaluationSequence: number;
  readonly stage: GuardStage;
  readonly direction?: GuardDirection;
  readonly action?: ActionKind;
  readonly channel?: Channel;
  readonly actor: GuardActorRef;
  readonly settingsRevision: number;
  readonly reason: GuardReasonCode;
  readonly occurredAt: string;
  readonly caseId?: string;
  readonly messageId?: string;
  readonly proposalId?: string;
  readonly operationId?: string;
  readonly previousDecisionId?: string;
  readonly businessDecisionId?: string;
  readonly checkedRules?: readonly GuardReasonCode[];
}

function blockDecision(input: BlockInput): GuardDecision {
  return buildGuardDecision({
    companyId: input.companyId,
    logicalRequestId: input.logicalRequestId,
    evaluationSequence: input.evaluationSequence,
    stage: input.stage,
    ...(input.direction === undefined ? {} : { direction: input.direction }),
    ...(input.action === undefined ? {} : { action: input.action }),
    ...(input.channel === undefined ? {} : { channel: input.channel }),
    actor: input.actor,
    ...(input.caseId === undefined ? {} : { caseId: input.caseId }),
    ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
    ...(input.proposalId === undefined ? {} : { proposalId: input.proposalId }),
    ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
    ...(input.previousDecisionId === undefined ? {} : { previousDecisionId: input.previousDecisionId }),
    ...(input.businessDecisionId === undefined
      ? {}
      : { businessDecisionId: input.businessDecisionId }),
    settingsRevision: input.settingsRevision,
    detectorRelease: GUARD_DETECTOR_RELEASE,
    outcome: 'block',
    winningRule: input.reason,
    reasonCodes: [input.reason],
    checkedRules: [...new Set(input.checkedRules ?? [input.reason])],
    occurredAt: input.occurredAt,
  });
}

/**
 * The stages and releases whose identifiers were derived from content before this build.
 *
 * Kept next to the outward projection because it is the predicate the read uses to decide that a
 * row must carry an alias. Migration-time dispositions are excluded by actor kind: their
 * identifiers are content-free and need no mapping.
 */
const PRIOR_IDENTIFIER_STAGES: ReadonlySet<GuardStage> = new Set<GuardStage>([
  'legacy_projection',
  'preparation',
]);

const PRIOR_IDENTIFIER_RELEASES: ReadonlySet<string> = new Set<string>(LEGACY_GUARD_RULESET_RELEASES);

function isPriorContentDerived(decision: GuardDecision): boolean {
  return (
    PRIOR_IDENTIFIER_STAGES.has(decision.stage) &&
    PRIOR_IDENTIFIER_RELEASES.has(decision.rulesetRelease) &&
    decision.actor.kind !== 'system'
  );
}

export class GuardDecisionService {
  constructor(private readonly deps: GuardServiceDependencies) {}

  /**
   * Tenant-scoped, stably paginated decision read for an authorized reader.
   *
   * The documents are projected outward through the identifier aliases before they are
   * returned: a decision recorded by the earlier web projection path has a logical request and
   * an identifier that were derived from text, so a reader is served the independently
   * generated reference instead. The stored row is untouched, `previousDecisionId` is projected
   * the same way, and the pagination cursor carries the public identifier so a page boundary
   * never publishes a stored one. A cursor handed back to us is translated the other way before
   * the range query runs. Everything for one page happens in one transaction, so a page cannot
   * mix two views of the mapping.
   */
  async readDecisions(
    companyId: string,
    query: { caseId?: string; stage?: GuardStage; limit?: number; cursor?: string } = {},
  ) {
    return this.deps.store.transaction(companyId, async (scope) => {
      const cursor =
        query.cursor === undefined
          ? undefined
          : await this.projectCursorInward(scope, companyId, query.cursor);
      const page = await scope.decisions.list(companyId, {
        ...(query.caseId === undefined ? {} : { caseId: query.caseId }),
        ...(query.stage === undefined ? {} : { stage: query.stage }),
        ...(query.limit === undefined ? {} : { limit: query.limit }),
        ...(cursor === undefined ? {} : { cursor }),
      });
      return this.projectPageOutward(scope, companyId, page);
    });
  }

  /** Translate a public cursor back to the stored identifier its position was taken from. */
  private async projectCursorInward(
    scope: GuardScope,
    companyId: string,
    cursor: string,
  ): Promise<string> {
    const separator = cursor.lastIndexOf('~');
    if (separator < 0) return cursor;
    const publicId = cursor.slice(separator + 1);
    const stored = await scope.aliases.storedIds(companyId, 'decision', [publicId]);
    const storedId = stored.get(publicId);
    return storedId === undefined ? cursor : `${cursor.slice(0, separator)}~${storedId}`;
  }

  /** Serve the page with every identifier replaced by its public reference. */
  private async projectPageOutward(
    scope: GuardScope,
    companyId: string,
    page: { readonly decisions: readonly GuardDecision[]; readonly nextCursor?: string },
  ): Promise<{ decisions: readonly GuardDecision[]; nextCursor?: string }> {
    const decisionIds = new Set<string>();
    const logicalIds = new Set<string>();
    for (const decision of page.decisions) {
      decisionIds.add(decision.decisionId);
      logicalIds.add(decision.logicalRequestId);
      if (decision.previousDecisionId !== undefined) decisionIds.add(decision.previousDecisionId);
    }
    const cursorSeparator = page.nextCursor === undefined ? -1 : page.nextCursor.lastIndexOf('~');
    const nextCursorId =
      page.nextCursor === undefined || cursorSeparator < 0
        ? undefined
        : page.nextCursor.slice(cursorSeparator + 1);
    if (nextCursorId !== undefined) decisionIds.add(nextCursorId);

    const [decisions, logical] = await Promise.all([
      scope.aliases.publicIds(companyId, 'decision', [...decisionIds]),
      scope.aliases.publicIds(companyId, 'logical_request', [...logicalIds]),
    ]);

    // Fail closed: a decision the prior web path recorded under a content-derived identifier is
    // only served through its alias. A missing mapping is refused, not papered over with the
    // stored value.
    for (const decision of page.decisions) {
      if (!isPriorContentDerived(decision)) continue;
      if (!decisions.has(decision.decisionId) || !logical.has(decision.logicalRequestId)) {
        throw new GuardIdentifierAliasMissingError();
      }
    }

    const project = (id: string, map: ReadonlyMap<string, string>): string => map.get(id) ?? id;
    const publicCursor =
      page.nextCursor === undefined || nextCursorId === undefined
        ? undefined
        : `${page.nextCursor.slice(0, cursorSeparator)}~${project(nextCursorId, decisions)}`;
    return {
      decisions: page.decisions.map((decision) => ({
        ...decision,
        decisionId: project(decision.decisionId, decisions),
        logicalRequestId: project(decision.logicalRequestId, logical),
        ...(decision.previousDecisionId === undefined
          ? {}
          : { previousDecisionId: project(decision.previousDecisionId, decisions) }),
      })),
      ...(page.nextCursor === undefined
        ? {}
        : { nextCursor: publicCursor ?? page.nextCursor }),
    };
  }

  /** The authoritative quote binding recorded for a proposal, for dispatch time. */
  async readQuoteBinding(companyId: string, proposalId: string) {
    return this.deps.store.transaction(companyId, (scope) => scope.quotes.find(companyId, proposalId));
  }

  /**
   * The committed checkpoint for one stable delivery scope, if this company admitted it.
   *
   * This is the only read a retry needs: the sanitized fields it returns are the record the
   * intake decision wrote, so a retry resumes content the platform already checked instead
   * of replaying raw text from a browser. A company with no checkpoint for the scope gets
   * `null`, and the caller asks for fresh input.
   */
  async readCheckpoint(companyId: string, channel: Channel, deliveryRef: string) {
    return this.deps.store.transaction(companyId, (scope) => scope.inbox.find(companyId, channel, deliveryRef));
  }

  /**
   * One recorded decision by its identifier, within this company.
   *
   * A stored checkpoint or intent names the decision that wrote it. Reading that decision is
   * how a caller recovers the exact scope the admission was taken under — including the case
   * that was known at the time — instead of projecting today's view of the conversation back
   * onto it.
   */
  async readDecision(companyId: string, decisionId: string) {
    return this.deps.store.transaction(companyId, (scope) => scope.decisions.findById(companyId, decisionId));
  }

  /**
   * The sanitized checkpoint for one delivery, with its intake disposition.
   *
   * This is the resumable record an ordinary retry opens after a restart: the fields are
   * already checked and redacted, the decision that admitted them is named, and the status
   * says whether the downstream work still has to be finished.
   */
  async readIntake(
    companyId: string,
    channel: Channel,
    deliveryRef: string,
  ): Promise<GuardIntakeRecord | null> {
    return this.deps.store.transaction(companyId, (scope) => scope.inbox.find(companyId, channel, deliveryRef));
  }

  /**
   * Bind one authenticated inbound delivery to the original it presents, and report any result
   * an earlier attempt already recorded for it.
   *
   * The checkpoint is read first, in the same transaction as the witness, so the answer is one
   * consistent view and the checkpoint decides which comparison is allowed.
   *
   * Without a checkpoint this is the first sight of the original, and the claim records it:
   * an expired row is replaced there because retention bounds the window in which a candidate
   * can still be compared, and nothing durable is attributed to it yet.
   *
   * With a checkpoint, the original was already admitted and the witness of that admission is
   * the only thing this delivery can be resumed against. It is therefore read, never claimed:
   * writing or refreshing a row here would let this attempt name an older checkpoint with an
   * original it presented later, so the answer is `equal` for the live same-version row, and
   * `unproven` for an absent, expired or rotated-key one — on every attempt, not just the first
   * after the window lapsed. `conflict` still means another original was recorded for the
   * delivery identity.
   */
  async bindInboundDelivery(request: InboundDeliveryBindingRequest): Promise<InboundDeliveryBinding> {
    try {
      return await this.deps.store.transaction(request.companyId, async (scope) => {
        const checkpoint = await scope.inbox.find(
          request.companyId,
          request.channel,
          request.deliveryRef,
        );
        if (checkpoint !== null) {
          const recorded = await scope.fingerprints.find(request.companyId, request.witness.scope);
          if (recorded === null) return { witness: 'unproven', checkpoint };
          // One row per stable scope: a row recorded under another key version, or past its
          // retention window, cannot prove the original this checkpoint was taken for.
          const live = Date.parse(recorded.expiresAt) > Date.parse(request.witness.now);
          if (!live || recorded.keyVersion !== request.witness.keyVersion) {
            return { witness: 'unproven', checkpoint };
          }
          return {
            witness: recorded.candidate === request.witness.candidate ? 'equal' : 'conflict',
            checkpoint,
          };
        }
        const claim = await scope.fingerprints.claim({
          companyId: request.companyId,
          scope: request.witness.scope,
          candidate: request.witness.candidate,
          keyVersion: request.witness.keyVersion,
          logicalRequestId: request.logicalRequestId,
          stage: 'intake',
          evaluationSequence: 1,
          expiresAt: request.witness.expiresAt,
          now: request.witness.now,
        });
        return { witness: claim.kind, checkpoint };
      });
    } catch {
      // A witness that cannot be written or compared proves nothing, so the caller treats the
      // delivery as unbound and asks the provider to retry.
      throw new GuardUnavailableError('decision_unavailable');
    }
  }

  /**
   * Record that the work an admitted intake authorised is durably finished.
   *
   * The completion is one fenced transition per delivery, so two attempts that finish the same
   * delivery at once produce exactly one `completed`; the other is told the outcome already
   * exists. The caller must keep its own downstream handler idempotent for the stable delivery
   * identity, because a crash between the handler and this transition is resumed by running it
   * again — the transition bounds how often the *completion* is recorded, not how often a
   * partially finished handler is retried.
   */
  async completeIntake(request: IntakeCompleteRequest): Promise<GuardIntakeCompleteResult> {
    const completedAt = request.completedAt ?? this.deps.clock.now();
    const completionToken = deterministicGuardId('guard-intake-completion', [
      request.companyId,
      request.channel,
      request.deliveryRef,
      request.completionRef,
    ]);
    try {
      return await this.deps.store.transaction(request.companyId, (scope) =>
        scope.inbox.complete({
          companyId: request.companyId,
          channel: request.channel,
          deliveryRef: request.deliveryRef,
          completionToken,
          completedAt,
        }),
      );
    } catch {
      throw new GuardUnavailableError('decision_unavailable');
    }
  }

  /**
   * A content-free read of the policy in force for one company, and proof the ledger answers.
   *
   * A channel that must prove the guard is reachable *before* it performs provider I/O — giving
   * a recording to speech-to-text, for example — asks this first. It reads the active revision
   * and probes the decision ledger in the same transaction, and writes nothing: no candidate, no
   * checkpoint and no decision. Reading the policy alone is not enough, because a readable
   * revision with an unreachable ledger would permit speech the platform could never record when
   * the admission is appended — and the recording would already be with a vendor. A probe that
   * cannot answer is therefore a retryable service fault, and no trusted recording is handed on.
   */
  async readActiveRevision(companyId: string): Promise<number> {
    return (await this.readActiveSettings(companyId)).revision;
  }

  /**
   * The policy in force for one company, and nothing written.
   *
   * A channel that has to settle an immutable bound before it can decide any content — the
   * accepted callback envelope, measured on the signed original bytes, before a recording is
   * handed to speech-to-text — reads the active settings here. An absent revision is the code
   * default; a malformed or unreadable one is a fault, never the default.
   *
   * The read is also the proof that the ledger the resulting admission would append to answers.
   * `latest` is a bounded read for one opaque probe scope: it writes nothing and names no
   * candidate. Reading the policy alone is not enough, because a readable revision with an
   * unreachable ledger would permit I/O the platform could never record.
   */
  async readActiveSettings(companyId: string): Promise<ResolvedGuardSettings> {
    try {
      return await this.deps.store.transaction(companyId, async (scope) => {
        const settings = resolveGuardSettings(await scope.settings.readActive(companyId));
        await scope.decisions.latest(companyId, probeScope(companyId), 'intake');
        return settings;
      });
    } catch {
      // An unreadable or malformed revision, or an unreachable ledger, is unavailable, never an
      // implicit default and never a licence to reach I/O the platform cannot record.
      throw new GuardUnavailableError('settings_unavailable');
    }
  }

  /**
   * Recorded dispatch attempts whose provider outcome is still unknown, for operator lookup.
   *
   * The query asks the store for `claimed` intents — the only status that means "a dispatch
   * attempt was granted and no definitive answer was recorded" — and does so *before* the limit
   * is applied, so a company's parked attempts cannot be crowded out of the page by pending or
   * settled rows. A `sent` or `failed` intent is a definitive result and is never listed here.
   *
   * The projection is deliberately safe: references, the channel, the revision and the claim
   * timestamps, never the recipient or the projected fields. Every row is labelled as needing
   * review, and nothing here offers a resend: an expired claim stays fenced exactly as a live
   * one does, because the provider may already hold the effect.
   */
  async readParkedDispatches(
    companyId: string,
    query: { channel?: Channel; limit?: number } = {},
  ): Promise<readonly ParkedDispatch[]> {
    const outboxQuery: GuardOutboxQuery = {
      status: 'claimed',
      ...(query.channel === undefined ? {} : { channel: query.channel }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
    };
    const now = Date.parse(this.deps.clock.now());
    return this.deps.store.transaction(companyId, async (scope) => {
      const intents = await scope.outbox.list(companyId, outboxQuery);
      const parked = intents.filter((intent) => intent.status === 'claimed');
      if (parked.length === 0) return [];

      // The references a reader sees are projected outward, exactly as the decision read does:
      // a preparation decision the earlier web path recorded carries an identifier derived
      // from text, so an operator is served the independently generated alias instead. A
      // mapping that is missing for such a row refuses the page rather than publishing the
      // stored identifier.
      const decisionIds = [...new Set(parked.map((intent) => intent.decisionId))];
      const logicalIds = [...new Set(parked.map((intent) => intent.logicalRequestId))];
      const [decisions, logical] = await Promise.all([
        scope.aliases.publicIds(companyId, 'decision', decisionIds),
        scope.aliases.publicIds(companyId, 'logical_request', logicalIds),
      ]);
      for (const intent of parked) {
        const cited = await scope.decisions.findById(companyId, intent.decisionId);
        if (cited === null || !isPriorContentDerived(cited)) continue;
        if (!decisions.has(intent.decisionId) || !logical.has(intent.logicalRequestId)) {
          throw new GuardIdentifierAliasMissingError();
        }
      }
      const project = (id: string, map: ReadonlyMap<string, string>): string => map.get(id) ?? id;

      return parked.map((intent) => {
        const expiresAt = intent.claimExpiresAt === undefined ? undefined : Date.parse(intent.claimExpiresAt);
        // A lease that has run out is not evidence that nothing was sent: it is the same unknown
        // outcome, named for what it is, so an operator can tell "still in flight" from "the
        // attempt went quiet" without either being read as a definitive result.
        const reason: ParkedDispatch['reason'] =
          expiresAt !== undefined && Number.isFinite(expiresAt) && expiresAt <= now
            ? 'claim_expired'
            : 'unknown_outcome';
        return {
          intentId: intent.intentId,
          logicalRequestId: project(intent.logicalRequestId, logical),
          channel: intent.channel,
          status: intent.status,
          settingsRevision: intent.settingsRevision,
          decisionId: project(intent.decisionId, decisions),
          ...(intent.claimedAt === undefined ? {} : { claimedAt: intent.claimedAt }),
          ...(intent.claimExpiresAt === undefined ? {} : { claimExpiresAt: intent.claimExpiresAt }),
          needsReview: true as const,
          reason,
          settlement: 'claim_only' as const,
        };
      });
    });
  }

  /**
   * Record a definitive provider outcome against the exact claim that dispatched the effect.
   *
   * A settled intent becomes a fact rather than an unknown: the operator lookup leaves it out,
   * and no code path can resend it, because only a pending intent can be claimed. A settlement
   * that names another attempt's token is fenced and changes nothing.
   */
  async settleIntent(request: SettleIntentRequest): Promise<GuardIntentSettleResult> {
    try {
      return await this.deps.store.transaction(request.companyId, (scope) =>
        scope.outbox.settle({
          companyId: request.companyId,
          logicalRequestId: request.logicalRequestId,
          claimToken: request.claimToken,
          status: request.status,
        }),
      );
    } catch {
      throw new GuardUnavailableError('decision_unavailable');
    }
  }

  async evaluateContent(request: ContentRecordRequest): Promise<GuardEvaluation> {
    return this.deps.store.transaction(request.companyId, (scope) =>
      this.evaluateContentWithin(scope, request),
    );
  }

  /** Decide one value a reader is about to see again, in its own transaction. */
  async evaluateMaterialized(request: MaterializedContentRequest): Promise<GuardEvaluation> {
    return this.deps.store.transaction(request.companyId, (scope) =>
      this.evaluateMaterializedWithin(scope, request),
    );
  }

  /**
   * The same read decision inside the caller's transaction.
   *
   * The slot is resolved and claimed in the transaction that records the decision, so two
   * readers of one field cannot both take the same sequence: the fingerprint claim at the
   * chosen slot either proves this value equal to the recorded one, takes an unused slot or
   * reports the race as a conflict.
   */
  async evaluateMaterializedWithin(
    scope: GuardScope,
    request: MaterializedContentRequest,
  ): Promise<GuardEvaluation> {
    const now = this.deps.clock.now();
    // A configured proof is detected before anything is derived from the value: not a candidate
    // digest, not a slot comparison. A proof-bearing value is refused as the one disposition, so
    // no keyed digest of a verification answer is ever computed or stored.
    const proofPresent =
      containsConfiguredProof(request.text, request.configuredProofs) ||
      (request.subject !== undefined &&
        containsConfiguredProof(request.subject, request.configuredProofs));
    if (proofPresent) {
      return this.appendConflict(
        scope,
        { ...request, evaluationSequence: 1 },
        await this.currentRevision(scope, request.companyId),
        now,
        'verification_secret',
        ['verification_secret'],
      );
    }

    const latest = await scope.decisions.latest(request.companyId, request.logicalRequestId, request.stage);
    const candidate = this.candidateOf(request);

    // Replay only a slot whose restricted digest still proves this exact value inside the
    // comparison window. Otherwise the value is new at this content-free slot, or the window
    // that proved it has lapsed, and it takes the next free sequence.
    let sequence = 1;
    if (latest !== null) {
      const recordedScope = slotScope(request.fingerprint.scope, latest.evaluationSequence);
      const recorded = await scope.fingerprints.find(request.companyId, recordedScope);
      // The recorded digest is comparable only under the very scope and key version that
      // produced it: a rotated key makes an old digest meaningless rather than unequal, so the
      // value takes the next sequence instead of being compared across key versions.
      const provesThisValue =
        recorded !== null &&
        recorded.keyVersion === request.fingerprint.key.keyVersion &&
        Date.parse(recorded.expiresAt) > Date.parse(now) &&
        recorded.candidate ===
          replayFingerprint(recordedScope, candidate, request.fingerprint.key);
      sequence = provesThisValue ? latest.evaluationSequence : latest.evaluationSequence + 1;
    }
    if (sequence > MAX_SEQUENCE) {
      // The slot has no wider counter. Refuse rather than clamp onto a sequence that already
      // holds another value, which would report a conflict the caller cannot act on.
      return this.appendConflict(
        scope,
        request,
        await this.currentRevision(scope, request.companyId),
        now,
        'replay_conflict',
      );
    }

    return this.evaluateContentWithin(scope, {
      ...request,
      evaluationSequence: sequence,
      effects: {
        fingerprint: {
          scope: slotScope(request.fingerprint.scope, sequence),
          key: request.fingerprint.key,
          expiresAt: request.fingerprint.expiresAt,
        },
      },
    });
  }

  /**
   * The active settings revision for a company, without deciding anything.
   *
   * A refusal that has to name the revision it was recorded under reads it here. An unreadable
   * revision blocks: the caller reports an unavailable guard rather than recording a disposition
   * under a revision it could not see.
   */
  private async currentRevision(scope: GuardScope, companyId: string): Promise<number> {
    try {
      return resolveGuardSettings(await scope.settings.readActive(companyId)).revision;
    } catch {
      throw new GuardUnavailableError('settings_unavailable');
    }
  }

  /** The exact tuple one candidate is compared by; see `ReplayCandidate`. */
  private candidateOf(request: ContentRecordRequest): ReplayCandidate {
    const effects = request.effects;
    return {
      companyId: request.companyId,
      logicalRequestId: request.logicalRequestId,
      stage: request.stage,
      direction: request.direction,
      ...(request.channel === undefined ? {} : { channel: request.channel }),
      ...(effects?.outbox === undefined
        ? {}
        : {
            endpointRef: effects.outbox.endpointRef,
            recipient: effects.outbox.recipient,
            // Only a send that carries a route is compared by it; every other outbound candidate
            // keeps the tuple — and the recorded fingerprint — it already had.
            ...(effects.outbox.providerRouting === undefined
              ? {}
              : { providerRouting: effects.outbox.providerRouting }),
          }),
      ...(effects?.inbox === undefined ? {} : { endpointRef: effects.inbox.endpointRef }),
      ...(request.caseId === undefined ? {} : { caseId: request.caseId }),
      text: request.text,
      ...(request.subject === undefined ? {} : { subject: request.subject }),
      ...(request.deliveryFacts === undefined ? {} : { delivery: request.deliveryFacts }),
      ...(request.attachments === undefined ? {} : { attachments: request.attachments }),
      ...(request.structuredNames === undefined
        ? {}
        : { structuredNames: request.structuredNames }),
      ...(request.protectedTerms === undefined ? {} : { protectedTerms: request.protectedTerms }),
      ...(request.endpointLimits === undefined ? {} : { endpointLimits: request.endpointLimits }),
      ...(request.template === undefined ? {} : { template: request.template }),
      ...(request.projectionFields === undefined ? {} : { fields: request.projectionFields }),
    };
  }

  /**
   * The same evaluation inside a transaction the caller already owns.
   *
   * A writer that must persist the decision together with the row it admits — the transcript
   * reply, for example — cannot open a second transaction around it. It passes its own scope
   * so the decision, the intent and the admitted content commit or roll back as one.
   *
   * `admission` names the discipline the caller takes its intake decision under. A request that
   * does not match the discipline it asks for keeps the legacy one, so the mode can never widen
   * what any other path records.
   */
  async evaluateContentWithin(
    scope: GuardScope,
    request: ContentRecordRequest,
    admission?: ContentAdmissionMode,
  ): Promise<GuardEvaluation> {
      const now = this.deps.clock.now();
      const sequence = request.evaluationSequence ?? 1;
      const stage = request.stage;
      // The complete projection this evaluation decides: the body and every other value the
      // effect delivers. They are judged together, so no field is admitted after the body.
      const projectionFields: readonly ContentProjectionField[] = request.projectionFields ?? [];
      // The owned API's intake discipline, claimed only for the one shape that API admits: an
      // inbound web chat intake that writes this delivery's checkpoint and no send intent. Any
      // other request keeps the legacy discipline, whatever the caller asked for.
      const apiIntakeAdmission =
        admission === 'api_owned_intake' &&
        stage === 'intake' &&
        request.direction === 'inbound' &&
        request.channel === 'web_chat' &&
        request.effects?.inbox !== undefined &&
        request.effects.outbox === undefined;

      const resolved = await this.readSettings(scope, request.companyId, now, {
        companyId: request.companyId,
        logicalRequestId: request.logicalRequestId,
        evaluationSequence: sequence,
        stage,
        direction: request.direction,
        ...(request.channel === undefined ? {} : { channel: request.channel }),
        actor: request.actor,
        ...(request.caseId === undefined ? {} : { caseId: request.caseId }),
        ...(request.messageId === undefined ? {} : { messageId: request.messageId }),
        ...(request.previousDecisionId === undefined
          ? {}
          : { previousDecisionId: request.previousDecisionId }),
        ...(request.businessDecisionId === undefined
          ? {}
          : { businessDecisionId: request.businessDecisionId }),
        occurredAt: now,
      });
      if (resolved.kind === 'decision') {
        // The owned API admits nothing under a configuration it cannot read, and it must not
        // spend the delivery's admission deciding that: the refusal is a retryable guard fault
        // here, so the caller's transaction rolls back and the submission can be tried again.
        if (apiIntakeAdmission) throw new GuardUnavailableError('settings_unavailable');
        return { decision: resolved.decision, replayed: false };
      }
      const settings = resolved.settings;

      // The policy this request is judged by, built once. The recording path and a replay
      // that has to re-derive a projection both judge the exact same input.
      const policyInput: ContentPolicyInput = {
        settings,
        direction: request.direction,
        text: request.text,
        ...(request.subject === undefined ? {} : { subject: request.subject }),
        ...(request.measuredCodeUnits === undefined
          ? {}
          : { measuredCodeUnits: request.measuredCodeUnits }),
        ...(request.subjectCodeUnits === undefined
          ? {}
          : { subjectCodeUnits: request.subjectCodeUnits }),
        ...(request.smsSegments === undefined ? {} : { smsSegments: request.smsSegments }),
        ...(request.measureSegments === undefined ? {} : { measureSegments: request.measureSegments }),
        ...(request.envelopeBytes === undefined ? {} : { envelopeBytes: request.envelopeBytes }),
        ...(request.attachments === undefined ? {} : { attachments: request.attachments }),
        ...(request.structuredNames === undefined ? {} : { structuredNames: request.structuredNames }),
        ...(request.configuredProofs === undefined ? {} : { configuredProofs: request.configuredProofs }),
        ...(request.protectedTerms === undefined ? {} : { protectedTerms: request.protectedTerms }),
        ...(request.endpointLimits === undefined ? {} : { endpointLimits: request.endpointLimits }),
      };
      const replay = (original: GuardDecision) =>
        this.replayWithProjection(
          scope,
          original,
          policyInput,
          request.template,
          projectionFields,
        );

      const prior = await scope.decisions.find(request.companyId, request.logicalRequestId, stage, sequence);
      const effects = request.effects;
      const hasEffect = effects?.inbox !== undefined || effects?.outbox !== undefined;
      const fingerprintEffect = effects?.fingerprint;

      // A generic candidate that carries a configured synthetic proof is refused before any
      // keyed binding exists: the proof must never enter a fingerprint, and no generic turn
      // may consume a verification answer. The refusal is the only disposition recorded. A
      // subsidiary field is the same candidate as the body here: a proof in a next-step
      // summary or an external reference would be delivered just as plainly.
      const proofPresent =
        containsConfiguredProof(request.text, request.configuredProofs) ||
        (request.subject !== undefined &&
          containsConfiguredProof(request.subject, request.configuredProofs)) ||
        projectionFields.some((field) =>
          containsConfiguredProof(field.text, request.configuredProofs),
        );
      if (proofPresent) {
        return this.appendConflict(scope, request, settings.revision, now, 'verification_secret', [
          'verification_secret',
        ]);
      }

      // The one aggregate this candidate is judged by, decided once and before anything is
      // derived from it. Its inputs are the measured size of the complete submission rather than
      // the trimmed projection, so a hard or active body cap, a malformed or payment-bearing
      // body, a labelled verification answer and a profile that blocks by default are all
      // decided here, from the text the caller actually submitted. The recording path below
      // takes its disposition from this same value.
      //
      // Only the owned API's intake discipline decides it here. A legacy request keeps the place
      // it always evaluated at — after the fingerprint claim and the recorded-scope reads below —
      // so this early value is claimed for the one shape that has to refuse before it claims a
      // keyed binding, and every other path keeps its original order.
      const earlyPolicy = apiIntakeAdmission
        ? evaluateProjectionPolicy(policyInput, projectionFields)
        : undefined;

      // The owned API records a policy block as one bounded refusal before any keyed binding
      // exists. The refusal is appended at the next sequence of this logical request — never at
      // sequence 1, which is this delivery's own admission — so it claims no fingerprint, writes
      // no checkpoint and no send intent, and leaves that admission unspent for content the
      // policy has not refused.
      if (earlyPolicy !== undefined && earlyPolicy.outcome === 'block') {
        const reason = earlyPolicy.winningRule ?? earlyPolicy.reasonCodes[0] ?? 'allowed';
        return this.appendConflict(scope, request, settings.revision, now, reason, [
          ...new Set<GuardReasonCode>([...earlyPolicy.checkedRules, reason]),
        ]);
      }

      // ------------------------------------------------------- settle preconditions
      //
      // A checkpoint or a send intent already written for this scope is read first. It can
      // only be resumed from the candidate the fingerprint proves equal, so a stored effect
      // is never replayed for a request that differs in any field the decision read.
      const existingInbox =
        effects?.inbox === undefined
          ? null
          : await scope.inbox.find(request.companyId, effects.inbox.channel, effects.inbox.deliveryRef);
      const existingOutbox =
        effects?.outbox === undefined
          ? null
          : await scope.outbox.find(request.companyId, request.logicalRequestId);

      let fingerprint: string | undefined;
      if (fingerprintEffect !== undefined) {
        fingerprint = replayFingerprint(
          fingerprintEffect.scope,
          this.candidateOf(request),
          fingerprintEffect.key,
        );
        const claim = await scope.fingerprints.claim({
          companyId: request.companyId,
          scope: fingerprintEffect.scope,
          candidate: fingerprint,
          keyVersion: fingerprintEffect.key.keyVersion,
          logicalRequestId: request.logicalRequestId,
          stage,
          evaluationSequence: sequence,
          expiresAt: fingerprintEffect.expiresAt,
          now,
        });
        if (claim.kind === 'conflict') {
          // The keyed binding proves this attempt carries content the recorded one does not, so
          // the refusal is a new, linked decision: an earlier refusal for another candidate must
          // not be reused for it.
          return this.appendConflict(scope, request, settings.revision, now, 'replay_conflict', undefined, {
            reuse: false,
          });
        }
        if (claim.kind === 'equal') {
          const original = await scope.decisions.find(
            request.companyId,
            claim.row.logicalRequestId,
            claim.row.stage,
            claim.row.evaluationSequence,
          );
          if (original !== null) {
            // The fingerprint deliberately omits this attempt's own measurements — its
            // envelope size, the complete subject, the padded body, the encoded segments — so a
            // provider retry that re-encodes the same item still compares equal. Those values
            // are policy inputs, not content, so they are re-applied here: an attempt that now
            // breaches a cap is refused on its own evidence and never inherits the earlier
            // allow. A retry that stays inside every cap replays the recorded disposition.
            const breach =
              original.outcome === 'block' ? undefined : contentPreflightBreach(policyInput);
            if (breach !== undefined) {
              return this.appendReplayBreach(scope, request, settings.revision, now, breach, original);
            }
            return replay(original);
          }
          return this.appendConflict(scope, request, settings.revision, now, 'replay_conflict');
        }
      }

      if (hasEffect && (fingerprintEffect === undefined || fingerprint === undefined)) {
        // Admission with a durable effect needs a keyed binding. Refuse as the only
        // disposition rather than admitting content bound by nothing.
        return this.appendConflict(scope, request, settings.revision, now, 'guard_key_missing', [
          'guard_key_missing',
        ]);
      }

      if (existingInbox !== null || existingOutbox !== null) {
        // A checkpoint or a send intent already holds this scope and the fingerprint above did
        // not prove this candidate equal to the one that wrote it. Resuming it would authorize
        // a request the recorded decision never read, so the reuse is a linked refusal and the
        // original record stands untouched.
        return this.appendConflict(scope, request, settings.revision, now, 'replay_conflict');
      }

      // --------------------------------------------------------------------- decide
      // One disposition covers the whole projection. The owned API took it before the keyed
      // binding above and reuses that value here; every other request decides it now, where it has
      // always been decided, so a legacy path evaluates the policy once and in its original place.
      // A refused subsidiary value blocks the body with it, so the effect is never allowed on
      // half-checked content.
      const policy = earlyPolicy ?? evaluateProjectionPolicy(policyInput, projectionFields);

      const decision = buildGuardDecision({
        companyId: request.companyId,
        logicalRequestId: request.logicalRequestId,
        evaluationSequence: sequence,
        stage,
        direction: request.direction,
        ...(request.channel === undefined ? {} : { channel: request.channel }),
        actor: request.actor,
        ...(request.caseId === undefined ? {} : { caseId: request.caseId }),
        ...(request.messageId === undefined ? {} : { messageId: request.messageId }),
        ...(request.previousDecisionId === undefined
          ? {}
          : { previousDecisionId: request.previousDecisionId }),
        ...(request.businessDecisionId === undefined
          ? {}
          : { businessDecisionId: request.businessDecisionId }),
        settingsRevision: settings.revision,
        detectorRelease: GUARD_DETECTOR_RELEASE,
        outcome: policy.outcome,
        ...(policy.winningRule === undefined ? {} : { winningRule: policy.winningRule }),
        reasonCodes: policy.reasonCodes,
        checkedRules: policy.checkedRules,
        matchCounts: policy.matchCounts,
        ...(policy.ruleUnit === undefined ? {} : { ruleUnit: policy.ruleUnit }),
        occurredAt: now,
      });

      const appendResult = await this.append(scope, decision);
      if (appendResult.kind === 'conflict') {
        // A decision already occupies this logical request, stage and sequence, so the
        // fingerprint window that would have proved this candidate equal has lapsed: a
        // fingerprint is bounded by its own expiry. The recorded disposition therefore stands
        // only for a candidate that agrees with it in every evaluated rule, which is the same
        // comparison an equal replay makes. A candidate that disagrees is a linked refusal, so
        // an expired window can neither replay different content nor manufacture a conflict
        // against a value the ledger already admitted unchanged.
        if (prior !== null) {
          const recorded = await replay(prior);
          if (recorded.fields !== undefined || prior.outcome === 'block') return recorded;
        }
        return this.appendConflict(scope, request, settings.revision, now, 'replay_conflict', [
          ...policy.checkedRules,
          'replay_conflict',
        ]);
      }
      if (appendResult.kind === 'duplicate') {
        return replay(prior ?? decision);
      }

      if (policy.outcome === 'block' || policy.fields === undefined) {
        return { decision, replayed: false };
      }

      // The admitted projection, plus the approved template identity the rendered text
      // belongs to and the decided value of every other field it delivers. A transport that
      // follows the claim therefore sends the template and the field values this decision
      // covers, not the ones the caller names afterwards.
      const admittedFields: GuardSanitizedFields = {
        ...policy.fields,
        ...(request.template === undefined ? {} : { template: request.template }),
        ...(policy.values === undefined ? {} : { values: policy.values }),
      };

      if (!hasEffect || effects === undefined || fingerprint === undefined) {
        return { decision, replayed: false, fields: admittedFields };
      }

      const bindingKey = effects.fingerprint?.key;
      if (bindingKey === undefined) throw new GuardKeyRequiredError();
      const bindingDigest = keyedDigest(
        {
          fields: admittedFields,
          decisionId: decision.decisionId,
          logicalRequestId: request.logicalRequestId,
        },
        bindingKey,
      );
      const projection = checkedProjectionSchema.parse({
        contractVersion: '1.0',
        projectionId: this.deps.ids.next('projection'),
        companyId: request.companyId,
        direction: request.direction,
        stage,
        logicalRequestId: request.logicalRequestId,
        settingsRevision: settings.revision,
        rulesetRelease: decision.rulesetRelease,
        detectorRelease: GUARD_DETECTOR_RELEASE,
        ...(effects.outbox === undefined ? {} : { recipient: effects.outbox.recipient }),
        fields: admittedFields,
        decisionIds: [decision.decisionId],
        bindingDigest,
        issuedAt: now,
      });

      let checkpointId: string | undefined;
      let intentId: string | undefined;
      if (effects.inbox !== undefined) {
        checkpointId = this.deps.ids.next('checkpoint');
        const stored = await scope.inbox.put({
          checkpointId,
          companyId: request.companyId,
          logicalRequestId: request.logicalRequestId,
          channel: effects.inbox.channel,
          deliveryRef: effects.inbox.deliveryRef,
          ...(effects.inbox.messageId === undefined ? {} : { messageId: effects.inbox.messageId }),
          settingsRevision: settings.revision,
          decisionId: decision.decisionId,
          fields: admittedFields,
          bindingDigest,
          // The routing this admission was taken for, kept in the restricted checkpoint so a
          // retry resumes it rather than rebuilding it from its own copy of the callback.
          ...(request.deliveryFacts === undefined ? {} : { deliveryFacts: request.deliveryFacts }),
          createdAt: now,
        });
        if (stored.kind === 'conflict') throw new GuardConflictError('effect_conflict');
      }
      if (effects.outbox !== undefined) {
        intentId = this.deps.ids.next('intent');
        // The stored restricted document: the admitted sanitized projection, plus the exact
        // provider route when the transport carries one. The route is a typed, bounded member
        // beside the content fields rather than part of them, so the projection and every audit
        // reader keep seeing content only.
        const storedFields: GuardOutboxFields =
          effects.outbox.providerRouting === undefined
            ? admittedFields
            : { ...admittedFields, providerRouting: effects.outbox.providerRouting };
        const stored = await scope.outbox.put({
          intentId,
          companyId: request.companyId,
          logicalRequestId: request.logicalRequestId,
          channel: effects.outbox.channel,
          recipient: effects.outbox.recipient,
          settingsRevision: settings.revision,
          decisionId: decision.decisionId,
          fields: storedFields,
          // Bound to the exact scope as well as the exact fields, so the claim can prove both
          // before any provider I/O.
          bindingDigest: outboxBindingDigest(
            {
              companyId: request.companyId,
              logicalRequestId: request.logicalRequestId,
              channel: effects.outbox.channel,
              recipient: effects.outbox.recipient,
              decisionId: decision.decisionId,
              fields: admittedFields,
              ...(effects.outbox.providerRouting === undefined
                ? {}
                : { providerRouting: effects.outbox.providerRouting }),
            },
            bindingKey,
          ),
          createdAt: now,
        });
        if (stored.kind === 'conflict') throw new GuardConflictError('effect_conflict');
      }

      return {
        decision,
        replayed: false,
        fields: admittedFields,
        projection,
        ...(checkpointId === undefined ? {} : { checkpointId }),
        // The checkpoint this evaluation just committed is pending by construction: nothing
        // has been recorded about the downstream work yet.
        ...(checkpointId === undefined ? {} : { intakeStatus: 'pending' as const }),
        ...(checkpointId === undefined || effects.inbox?.messageId === undefined
          ? {}
          : { messageId: effects.inbox.messageId }),
        ...(checkpointId === undefined || request.deliveryFacts === undefined
          ? {}
          : { deliveryFacts: request.deliveryFacts }),
        ...(intentId === undefined ? {} : { intentId }),
      };
  }

  async evaluateBooking(request: BookingRecordRequest): Promise<BookingEvaluation> {
    const now = this.deps.clock.now();
    const sequence = request.evaluationSequence ?? 1;
    const stage = request.stage ?? 'preparation';
    const companyId = request.proposal.companyId;

    return this.deps.store.transaction(companyId, async (scope) => {
      const active = await scope.settings.readActive(companyId);
      const settings = resolveGuardSettings(active);
      const result = evaluateBookingChange({
        proposal: request.proposal,
        quote: request.quote,
        ...(request.tenantLimitMinor === undefined
          ? {}
          : { tenantLimitMinor: request.tenantLimitMinor }),
        now: request.now,
      });

      const blockShape = {
        companyId,
        logicalRequestId: request.logicalRequestId,
        stage,
        action: request.proposal.action,
        ...(request.channel === undefined ? {} : { channel: request.channel }),
        actor: request.actor,
        caseId: request.proposal.caseId,
        proposalId: request.proposal.proposalId,
        ...(request.operationId === undefined ? {} : { operationId: request.operationId }),
        ...(request.previousDecisionId === undefined
          ? {}
          : { previousDecisionId: request.previousDecisionId }),
        ...(request.businessDecisionId === undefined
          ? {}
          : { businessDecisionId: request.businessDecisionId }),
      } as const;

      // Settle the binding precondition before appending, so a binding that disagrees with
      // this evaluation never sits beside an admitted decision.
      //
      // A proposal keeps the one binding its admitted preparation recorded. Re-reading the
      // same unchanged terms yields a fresh per-slot quote id, a new issue/expiry window and a
      // new read timestamp, so comparing the stored binding with this candidate by value
      // reports a change where nothing the customer agreed to moved. The stored binding is
      // re-checked instead: first as recorded — digest, fee, ceiling and clock — then against
      // the current quote's authority, terms and booking/availability revisions with the
      // transient quote id deliberately ignored.
      const existing = await scope.quotes.find(companyId, request.proposal.proposalId);
      const recorded = await scope.decisions.latest(companyId, request.logicalRequestId, stage);
      let refusal: GuardReasonCode | null = null;
      if (existing !== null) {
        refusal =
          checkStoredQuoteBinding({
            binding: existing,
            proposal: request.proposal,
            now: request.now,
            ...(request.tenantLimitMinor === undefined
              ? {}
              : { tenantLimitMinor: request.tenantLimitMinor }),
          }) ??
          checkQuoteBinding({
            binding: existing,
            proposal: request.proposal,
            quote: request.quote,
            now: request.now,
            ...(request.tenantLimitMinor === undefined
              ? {}
              : { tenantLimitMinor: request.tenantLimitMinor }),
          });
      }

      if (refusal !== null) {
        // The terms, a revision, the recorded validity or the tenant's authorization moved
        // since the binding was recorded. Refuse at the next sequence, linked to what the
        // ledger already holds, and leave the original binding and its allow untouched: the
        // change now needs a fresh proposal and confirmation.
        const decision = blockDecision({
          ...blockShape,
          evaluationSequence: Math.min((recorded?.evaluationSequence ?? sequence) + 1, MAX_SEQUENCE),
          settingsRevision: settings.revision,
          reason: refusal,
          occurredAt: now,
          ...(recorded === null ? {} : { previousDecisionId: recorded.decisionId }),
        });
        const appended = await this.append(scope, decision);
        if (appended.kind === 'conflict') throw new GuardConflictError('sequence_conflict');
        return {
          decision,
          replayed: false,
          result: {
            outcome: 'block',
            reasonCodes: [refusal],
            winningRule: refusal,
            checkedRules: result.checkedRules,
          },
        };
      }

      // The recorded binding still holds and the current quote agrees on every term, version
      // and authorization. Recover the disposition that admitted it — the one active under the
      // revision in force now, never a superseded revision's allow — and keep the exact binding
      // the confirmation and the dispatch are bound to.
      if (existing !== null && result.outcome === 'allow') {
        if (
          recorded !== null &&
          recorded.outcome === 'allow' &&
          recorded.settingsRevision === settings.revision
        ) {
          return { decision: recorded, replayed: true, result: { ...result, binding: existing } };
        }
      }

      // A binding that survives the checks but was admitted under an earlier revision is
      // re-recorded, linked to the disposition it follows, so no old decision speaks for the
      // tightened policy.
      const decision = buildGuardDecision({
        ...blockShape,
        evaluationSequence:
          existing === null
            ? sequence
            : Math.min((recorded?.evaluationSequence ?? sequence) + 1, MAX_SEQUENCE),
        ...(existing === null || recorded === null ? {} : { previousDecisionId: recorded.decisionId }),
        settingsRevision: settings.revision,
        outcome: result.outcome,
        winningRule: result.winningRule,
        reasonCodes: result.reasonCodes,
        checkedRules: result.checkedRules,
        ...(result.ruleUnit === undefined ? {} : { ruleUnit: result.ruleUnit }),
        occurredAt: now,
      });

      const appended = await this.append(scope, decision);
      if (appended.kind === 'conflict') {
        const latest = await scope.decisions.latest(companyId, request.logicalRequestId, stage);
        const conflict = blockDecision({
          ...blockShape,
          evaluationSequence: Math.min((latest?.evaluationSequence ?? sequence) + 1, MAX_SEQUENCE),
          settingsRevision: settings.revision,
          reason: 'replay_conflict',
          occurredAt: now,
          ...(latest === null ? {} : { previousDecisionId: latest.decisionId }),
        });
        const conflictAppended = await this.append(scope, conflict);
        if (conflictAppended.kind === 'conflict') throw new GuardConflictError('sequence_conflict');
        return {
          decision: conflict,
          replayed: false,
          result: {
            outcome: 'block',
            reasonCodes: ['replay_conflict'],
            winningRule: 'replay_conflict',
            checkedRules: result.checkedRules,
          },
        };
      }
      // The binding that survives is the one already recorded: a fresh read of unchanged terms
      // must not replace it, and an equal put reports a duplicate rather than a change.
      const surviving: BookingGuardResult =
        existing === null || result.outcome !== 'allow' ? result : { ...result, binding: existing };

      if (appended.kind === 'duplicate') {
        return { ...(await this.replayEvaluation(scope, decision)), result: surviving };
      }

      if (surviving.binding !== undefined) {
        const stored = await scope.quotes.put(surviving.binding);
        if (stored.kind === 'conflict') throw new GuardConflictError('effect_conflict');
      }

      return { decision, replayed: false, result: surviving };
    });
  }

  async evaluateChallenge(request: ChallengeRecordRequest): Promise<ChallengeEvaluation> {
    const now = this.deps.clock.now();
    const sequence = request.evaluationSequence ?? 1;
    const use = evaluateChallengeUse(request.use);
    const allowed = use.kind === 'usable';
    const reason: GuardReasonCode = allowed ? 'allowed' : use.code;

    return this.deps.store.transaction(request.companyId, async (scope) => {
      const active = await scope.settings.readActive(request.companyId);
      const settings = resolveGuardSettings(active);
      const decision = buildGuardDecision({
        companyId: request.companyId,
        logicalRequestId: request.logicalRequestId,
        evaluationSequence: sequence,
        stage: 'effect_claim',
        action: 'identity.verify',
        ...(request.channel === undefined ? {} : { channel: request.channel }),
        actor: request.actor,
        ...(request.previousDecisionId === undefined
          ? {}
          : { previousDecisionId: request.previousDecisionId }),
        settingsRevision: settings.revision,
        outcome: allowed ? 'allow' : 'block',
        winningRule: reason,
        reasonCodes: [reason],
        // Only the comparisons this call reached; a skipped rule is never evidence.
        checkedRules: use.checkedRules,
        occurredAt: now,
      });
      const appended = await this.append(scope, decision);
      if (appended.kind === 'conflict') {
        const latest = await scope.decisions.latest(request.companyId, request.logicalRequestId, 'effect_claim');
        const conflict = blockDecision({
          companyId: request.companyId,
          logicalRequestId: request.logicalRequestId,
          evaluationSequence: Math.min((latest?.evaluationSequence ?? sequence) + 1, MAX_SEQUENCE),
          stage: 'effect_claim',
          actor: request.actor,
          settingsRevision: settings.revision,
          reason: 'replay_conflict',
          occurredAt: now,
          ...(latest === null ? {} : { previousDecisionId: latest.decisionId }),
        });
        const conflictAppended = await this.append(scope, conflict);
        if (conflictAppended.kind === 'conflict') throw new GuardConflictError('sequence_conflict');
        return { decision: conflict, replayed: false, use };
      }
      if (appended.kind === 'duplicate') {
        return { ...(await this.replayEvaluation(scope, decision)), use };
      }
      return { decision, replayed: false, use };
    });
  }

  /**
   * Record a refusal that happens *before* content evaluation.
   *
   * A malformed provider item, an unsupported attachment, a closed reply window or a consent
   * denial still belongs to an authenticated company and endpoint, so it leaves a typed
   * block. Nothing from the rejected item is recorded: the caller supplies only a bounded
   * reason and the stable scope the item belongs to.
   *
   * A caller that holds a transaction of its own records the same block through
   * `recordRefusalWithin`.
   */
  async recordRefusal(request: RefusalRecordRequest): Promise<GuardEvaluation> {
    return this.deps.store.transaction(request.companyId, (scope) =>
      this.recordRefusalWithin(scope, request),
    );
  }

  /**
   * The same refusal inside a transaction the caller already owns.
   *
   * A store that admits an authenticated submission together with its own rows cannot open a
   * second transaction around the refusal, so it passes the scope it already holds: the typed
   * block, the sequence it takes and the settings revision it names commit or roll back with
   * that work. Nothing else changes — the disposition, the reason, the replay and the conflict
   * handling are the ones the standalone path records.
   */
  async recordRefusalWithin(
    scope: GuardScope,
    request: RefusalRecordRequest,
  ): Promise<GuardEvaluation> {
    const now = request.occurredAt ?? this.deps.clock.now();
    const sequence = request.evaluationSequence ?? 1;
    const resolved = await this.readSettings(scope, request.companyId, now, {
      companyId: request.companyId,
      logicalRequestId: request.logicalRequestId,
      evaluationSequence: sequence,
      stage: request.stage,
      ...(request.direction === undefined ? {} : { direction: request.direction }),
      ...(request.channel === undefined ? {} : { channel: request.channel }),
      actor: request.actor,
      ...(request.caseId === undefined ? {} : { caseId: request.caseId }),
      ...(request.messageId === undefined ? {} : { messageId: request.messageId }),
      ...(request.previousDecisionId === undefined
        ? {}
        : { previousDecisionId: request.previousDecisionId }),
      ...(request.businessDecisionId === undefined
        ? {}
        : { businessDecisionId: request.businessDecisionId }),
      occurredAt: now,
    });
    if (resolved.kind === 'decision') {
      return { decision: resolved.decision, replayed: false };
    }
    const settings = resolved.settings;
    const prior = await scope.decisions.find(
      request.companyId,
      request.logicalRequestId,
      request.stage,
      sequence,
    );
    const decision = blockDecision({
      companyId: request.companyId,
      logicalRequestId: request.logicalRequestId,
      evaluationSequence: sequence,
      stage: request.stage,
      ...(request.direction === undefined ? {} : { direction: request.direction }),
      ...(request.channel === undefined ? {} : { channel: request.channel }),
      actor: request.actor,
      ...(request.caseId === undefined ? {} : { caseId: request.caseId }),
      ...(request.messageId === undefined ? {} : { messageId: request.messageId }),
      ...(request.previousDecisionId === undefined
        ? {}
        : { previousDecisionId: request.previousDecisionId }),
      ...(request.businessDecisionId === undefined
        ? {}
        : { businessDecisionId: request.businessDecisionId }),
      settingsRevision: settings.revision,
      reason: request.reason,
      occurredAt: now,
      checkedRules: request.checkedRules ?? [request.reason],
    });

    const appended = await this.append(scope, decision);
    if (appended.kind === 'conflict') {
      return this.appendRefusalConflict(scope, request, settings.revision, now);
    }
    if (appended.kind === 'duplicate') {
      return this.replayEvaluation(scope, prior ?? decision);
    }
    return { decision, replayed: false };
  }

  /**
   * Record the linkage of an admitted pre-case intake to its case and message.
   *
   * The event is append-only and is linked to the intake decision that admitted the content,
   * so the ledger shows the original pre-case decision and the exact case and message it
   * became. It carries that decision's own disposition instead of evaluating text again: a
   * message that was admitted with a redaction stays a redaction, and a blocked submission
   * cannot acquire a case-time approval. The stable logical request id names one linkage, and
   * an equal retry returns the recorded row, so a retry links once and never rewrites the
   * time or the settings revision the linkage was taken under.
   *
   * The cited decision must be the admission of this exact message: the decision's own message
   * id, or the durable checkpoint written beside the delivery when the row predates that field,
   * has to name it. Nothing else can prove that the case is adopting the delivery the platform
   * admitted rather than a message the caller named.
   */
  async recordAttachment(request: AttachmentRecordRequest): Promise<AttachmentEvaluation> {
    return this.deps.store.transaction(request.companyId, (scope) =>
      this.recordAttachmentWithin(scope, request),
    );
  }

  /** The same linkage inside a transaction the caller already owns. */
  async recordAttachmentWithin(
    scope: GuardScope,
    request: AttachmentRecordRequest,
  ): Promise<AttachmentEvaluation> {
    const logicalRequestId = deterministicGuardId('guard-case-attachment', [
      request.companyId,
      request.caseId,
      request.messageId,
    ]);

    // The linkage has one row per tenant, logical request, stage and sequence. Read it before
    // building a second one: a later retry of the same attach carries a different instant and a
    // possibly different active revision, and appending again would report a conflict against
    // the row this exact linkage already wrote. An equal record is returned exactly as it was
    // recorded — same time, same revision, same disposition — and a record that names another
    // intake decision, message or case is a ledger conflict, never a fresh approval.
    const prior = await scope.decisions.find(
      request.companyId,
      logicalRequestId,
      'intake',
      1,
    );
    if (prior !== null) {
      const sameLinkage =
        prior.previousDecisionId === request.intakeDecisionId &&
        prior.messageId === request.messageId &&
        prior.caseId === request.caseId;
      if (!sameLinkage) throw new GuardConflictError('sequence_conflict');
      return { decision: prior, created: false };
    }

    const cited = await scope.decisions.findById(request.companyId, request.intakeDecisionId);
    // Only an admitting intake decision of this company can be continued. A missing one, a
    // block, another stage, or a decision taken for a different message or case is a storage
    // integrity failure: nothing is appended and the caller must not attach unchecked work.
    if (
      cited === null ||
      cited.companyId !== request.companyId ||
      cited.stage !== 'intake' ||
      (cited.outcome !== 'allow' && cited.outcome !== 'redact') ||
      (cited.caseId !== undefined && cited.caseId !== request.caseId)
    ) {
      throw new GuardUnavailableError('decision_unavailable');
    }
    // The admission has to cover exactly this message, not merely some message of the same
    // conversation. The decision records the contract message id it admitted; a checkpoint
    // written before that field existed names it beside the durable delivery, so it is read
    // here too and must be the same admission. A checkpoint that names another decision, or a
    // decision and checkpoint that name another message, is a storage integrity failure. A row
    // written before either field existed is recovered only through the trusted scoped delivery
    // the caller names (see below), and refused otherwise.
    const checkpoint = await scope.inbox.findByLogicalRequest(request.companyId, cited.logicalRequestId);
    if (checkpoint !== null && checkpoint.decisionId !== cited.decisionId) {
      throw new GuardUnavailableError('decision_unavailable');
    }
    // Two rows of one admission that each name a message have to name the *same* message: a
    // disagreement is a storage integrity failure rather than an attachment to be decided.
    if (
      cited.messageId !== undefined &&
      checkpoint?.messageId !== undefined &&
      cited.messageId !== checkpoint.messageId
    ) {
      throw new GuardUnavailableError('decision_unavailable');
    }
    const admittedMessageId = cited.messageId ?? checkpoint?.messageId;
    if (admittedMessageId === undefined) {
      // The admission predates message ids. It is recoverable only through the scoped delivery
      // the caller can prove from its authenticated session and client delivery, and only when
      // that lookup resolves to this very checkpoint and decision. Attaching a row on the
      // caller's word would link the case to a delivery the platform cannot substantiate.
      const delivery = request.legacyDelivery;
      if (delivery === undefined) throw new GuardUnavailableError('decision_unavailable');
      const scoped =
        checkpoint === null
          ? null
          : await scope.inbox.find(request.companyId, delivery.channel, delivery.deliveryRef);
      if (
        checkpoint === null ||
        scoped === null ||
        scoped.checkpointId !== checkpoint.checkpointId ||
        scoped.decisionId !== cited.decisionId ||
        scoped.logicalRequestId !== cited.logicalRequestId ||
        delivery.logicalRequestId !== cited.logicalRequestId ||
        delivery.messageId !== request.messageId
      ) {
        throw new GuardUnavailableError('decision_unavailable');
      }
    } else if (admittedMessageId !== request.messageId) {
      throw new GuardUnavailableError('decision_unavailable');
    }
    let settings: ResolvedGuardSettings;
    try {
      settings = resolveGuardSettings(await scope.settings.readActive(request.companyId));
    } catch {
      throw new GuardUnavailableError('settings_unavailable');
    }

    const winningRule = cited.winningRule ?? 'allowed';
    const decision = buildGuardDecision({
      companyId: request.companyId,
      logicalRequestId,
      evaluationSequence: 1,
      stage: 'intake',
      ...(cited.direction === undefined ? {} : { direction: cited.direction }),
      ...(cited.channel === undefined ? {} : { channel: cited.channel }),
      actor: { kind: 'service' },
      caseId: request.caseId,
      messageId: request.messageId,
      previousDecisionId: cited.decisionId,
      settingsRevision: settings.revision,
      outcome: cited.outcome,
      winningRule,
      reasonCodes: [winningRule],
      checkedRules: [winningRule],
      occurredAt: request.at,
    });
    const appended = await this.append(scope, decision);
    if (appended.kind === 'conflict') throw new GuardConflictError('sequence_conflict');
    return { decision, created: appended.kind === 'appended' };
  }

  /**
   * Claim one local dispatch attempt for an already recorded send intent.
   *
   * The claim, the effect decision that admits it and the lease commit in one transaction:
   *
   * - the stored intent must still verify against its keyed binding, which covers the admitted
   *   fields *and* the scoped recipient, so altered content or a redirected send is refused;
   * - the decision the intent cites must still admit egress — an `allow`, or a `redact` whose
   *   masked projection is what the intent carries — recorded under the intent's own revision;
   * - the company's active revision must still be that revision, read under the same
   *   per-company lock the settings publisher takes, so a revision cannot be published in the
   *   window between the read and the claim. A later publication fences unclaimed work: the
   *   intent is not sent under a policy that superseded it, and the caller re-evaluates.
   *
   * A fence appends a typed `effect_claim` block linked to the preparation decision it
   * contradicts, and a won attempt appends the `effect_claim` that admits exactly this claim.
   * An unwritable ledger throws, so nothing is claimed and the caller must not send.
   *
   * A claimed intent, a sent intent or a failed intent is never reclaimed: a provider may
   * have received the message and there is no safe-retry evidence, so the caller reconciles
   * instead of resending. A lease that expired makes the intent no more reclaimable — it is
   * still fenced for lookup or operator reconciliation. Only a pending intent can be won.
   */
  async claimIntent(request: ClaimIntentRequest): Promise<ClaimIntentResult> {
    return this.deps.store.transaction(request.companyId, async (scope) => {
      const intent = await scope.outbox.find(request.companyId, request.logicalRequestId);
      if (intent === null) return { kind: 'not_found' };
      const now = this.deps.clock.now();
      const fence = (
        reason: GuardReasonCode,
        settingsRevision: number,
        // The preparation decision, once it has been read, so a later fence reuses it rather
        // than reading the same row twice. Fences taken before that read resolve it themselves.
        preparation?: GuardDecision | null,
      ): Promise<ClaimIntentResult> =>
        this.fenceClaim(scope, intent, reason, settingsRevision, now, preparation);

      // No key means the binding cannot be verified, and an unverifiable intent is never sent.
      if (request.key === undefined) return fence('guard_key_missing', intent.settingsRevision);
      const expected = outboxBindingDigest(
        {
          companyId: intent.companyId,
          logicalRequestId: intent.logicalRequestId,
          channel: intent.channel,
          recipient: intent.recipient,
          decisionId: intent.decisionId,
          // The route comes from the stored restricted document, never from this attempt, so an
          // intent whose route was replaced after the decision fails the binding here. An intent
          // written before routes were bound carries none and is compared by the fields alone —
          // the channel then refuses it for want of proof rather than resolving a fresh route.
          fields: guardSanitizedFieldsOf(intent.fields),
          ...(intent.fields.providerRouting === undefined
            ? {}
            : { providerRouting: intent.fields.providerRouting }),
        },
        request.key,
      );
      if (expected !== intent.bindingDigest) return fence('replay_conflict', intent.settingsRevision);

      const cited = await scope.decisions.findById(request.companyId, intent.decisionId);
      if (
        cited === null ||
        (cited.outcome !== 'allow' && cited.outcome !== 'redact') ||
        cited.settingsRevision !== intent.settingsRevision
      ) {
        return fence('authority_missing', intent.settingsRevision, cited);
      }

      // Read the revision that governs this attempt under the publication lock. The fence is
      // taken before the read, so the publisher either committed before this transaction or
      // waits for it; the claim below therefore cannot be admitted under a superseded policy.
      await scope.settings.fence(request.companyId);
      const settings = resolveGuardSettings(await scope.settings.readActive(request.companyId));
      if (settings.revision !== intent.settingsRevision) {
        return fence('authority_missing', settings.revision, cited);
      }

      const result = await scope.outbox.claim({
        companyId: request.companyId,
        logicalRequestId: request.logicalRequestId,
        claimToken: request.claimToken,
        claimedAt: request.claimedAt,
        leaseExpiresAt: request.leaseExpiresAt,
      });
      if (result.kind === 'already_claimed') return { kind: 'already_claimed', intent: result.intent };
      if (result.kind === 'not_found') return { kind: 'not_found' };
      if (result.intent.claimToken !== request.claimToken) {
        // Another attempt holds this scope; its own decision stands and nothing is resent.
        return { kind: 'already_claimed', intent: result.intent };
      }
      const decisionId = await this.admitClaim(scope, intent, cited, settings.revision, now);
      return { kind: 'winner', intent: result.intent, decisionId };
    });
  }

  /**
   * Append the typed refusal that fences one dispatch attempt.
   *
   * The block is linked to the preparation decision the intent cites, so the ledger shows the
   * admitted preparation and the claim that was refused after it rather than a silent absence.
   */
  private async fenceClaim(
    scope: GuardScope,
    intent: GuardIntentRecord,
    reason: GuardReasonCode,
    settingsRevision: number,
    now: string,
    preparation?: GuardDecision | null,
  ): Promise<ClaimIntentResult> {
    const latest = await scope.decisions.latest(intent.companyId, intent.logicalRequestId, 'effect_claim');
    // The refusal carries the case of the preparation decision it contradicts, resolved from the
    // exact cited decision when the caller did not already read it. A preparation the ledger no
    // longer holds leaves the refusal unscoped: no case is invented for a missing decision, and
    // none is taken from the candidate or the attempt.
    const citedPreparation =
      preparation === undefined
        ? await scope.decisions.findById(intent.companyId, intent.decisionId)
        : preparation;
    const decision = buildGuardDecision({
      companyId: intent.companyId,
      logicalRequestId: intent.logicalRequestId,
      evaluationSequence: latest === null ? 1 : Math.min(latest.evaluationSequence + 1, MAX_SEQUENCE),
      stage: 'effect_claim',
      channel: intent.channel,
      actor: { kind: 'automation' },
      ...(citedPreparation?.caseId === undefined ? {} : { caseId: citedPreparation.caseId }),
      previousDecisionId: intent.decisionId,
      settingsRevision,
      outcome: 'block',
      winningRule: reason,
      reasonCodes: [reason],
      checkedRules: [reason],
      occurredAt: now,
    });
    const appended = await this.append(scope, decision);
    if (appended.kind === 'conflict') throw new GuardConflictError('sequence_conflict');
    return { kind: 'fenced', reason };
  }

  /**
   * Append the effect decision that admits one won claim.
   *
   * It carries the disposition of the preparation decision it continues — an allow, or the
   * redact whose masked projection the intent holds — so a dispatch under a tightened policy
   * cannot inherit an older verdict by silence. It is written after the conditional claim in
   * the same transaction, so a lease and the decision that justifies it exist together.
   */
  private async admitClaim(
    scope: GuardScope,
    intent: GuardIntentRecord,
    cited: GuardDecision,
    settingsRevision: number,
    now: string,
  ): Promise<string> {
    const latest = await scope.decisions.latest(intent.companyId, intent.logicalRequestId, 'effect_claim');
    const winningRule = cited.winningRule ?? 'allowed';
    const decision = buildGuardDecision({
      companyId: intent.companyId,
      logicalRequestId: intent.logicalRequestId,
      evaluationSequence: latest === null ? 1 : Math.min(latest.evaluationSequence + 1, MAX_SEQUENCE),
      stage: 'effect_claim',
      channel: intent.channel,
      actor: { kind: 'automation' },
      // The admitted claim stays scoped to the case the trusted preparation decision was scoped
      // to. A preparation with no case leaves the claim unscoped, exactly as before.
      ...(cited.caseId === undefined ? {} : { caseId: cited.caseId }),
      previousDecisionId: intent.decisionId,
      settingsRevision,
      outcome: cited.outcome,
      winningRule,
      reasonCodes: [winningRule],
      checkedRules: ['replay_conflict', 'authority_missing', 'allowed'],
      occurredAt: now,
    });
    const appended = await this.append(scope, decision);
    if (appended.kind === 'conflict') throw new GuardConflictError('sequence_conflict');
    return decision.decisionId;
  }

  private async appendRefusalConflict(
    scope: GuardScope,
    request: RefusalRecordRequest,
    settingsRevision: number,
    now: string,
  ): Promise<GuardEvaluation> {
    const latest = await scope.decisions.latest(request.companyId, request.logicalRequestId, request.stage);
    const decision = blockDecision({
      companyId: request.companyId,
      logicalRequestId: request.logicalRequestId,
      evaluationSequence: Math.min(
        (latest?.evaluationSequence ?? (request.evaluationSequence ?? 1)) + 1,
        MAX_SEQUENCE,
      ),
      stage: request.stage,
      ...(request.direction === undefined ? {} : { direction: request.direction }),
      ...(request.channel === undefined ? {} : { channel: request.channel }),
      actor: request.actor,
      ...(request.caseId === undefined ? {} : { caseId: request.caseId }),
      ...(request.messageId === undefined ? {} : { messageId: request.messageId }),
      ...(latest === null ? {} : { previousDecisionId: latest.decisionId }),
      ...(request.businessDecisionId === undefined
        ? {}
        : { businessDecisionId: request.businessDecisionId }),
      settingsRevision,
      reason: 'replay_conflict',
      occurredAt: now,
      checkedRules: [request.reason, 'replay_conflict'],
    });
    const appended = await this.append(scope, decision);
    if (appended.kind === 'conflict') throw new GuardConflictError('sequence_conflict');
    return { decision, replayed: false };
  }

  /**
   * Record that an equal replay now exceeds an immutable bound.
   *
   * The refusal is typed, durable and linked to the disposition it contradicts, so an
   * over-limit or invalid authorised attempt has its own record even where an earlier
   * legitimate delivery exists. The same over-limit retry is answered with the refusal it
   * already has rather than appending one row per provider attempt.
   */
  private async appendReplayBreach(
    scope: GuardScope,
    request: ContentRecordRequest,
    settingsRevision: number,
    now: string,
    reason: GuardReasonCode,
    original: GuardDecision,
  ): Promise<GuardEvaluation> {
    const latest = await scope.decisions.latest(
      request.companyId,
      request.logicalRequestId,
      request.stage,
    );
    if (
      latest !== null &&
      latest.outcome === 'block' &&
      latest.winningRule === reason &&
      latest.previousDecisionId === original.decisionId
    ) {
      return { decision: latest, replayed: true };
    }
    const decision = blockDecision({
      companyId: request.companyId,
      logicalRequestId: request.logicalRequestId,
      evaluationSequence: Math.min((latest?.evaluationSequence ?? 1) + 1, MAX_SEQUENCE),
      stage: request.stage,
      direction: request.direction,
      ...(request.channel === undefined ? {} : { channel: request.channel }),
      actor: request.actor,
      ...(request.caseId === undefined ? {} : { caseId: request.caseId }),
      ...(request.messageId === undefined ? {} : { messageId: request.messageId }),
      previousDecisionId: latest?.decisionId ?? original.decisionId,
      ...(request.businessDecisionId === undefined
        ? {}
        : { businessDecisionId: request.businessDecisionId }),
      settingsRevision,
      reason,
      occurredAt: now,
      checkedRules: [reason],
    });
    const appended = await this.append(scope, decision);
    if (appended.kind === 'conflict') throw new GuardConflictError('sequence_conflict');
    return { decision, replayed: false };
  }

  /**
   * Append a block as the only disposition for this evaluation.
   *
   * A conflict block is linked to the decision it contradicts (`previousDecisionId`) and takes
   * a transactionally assigned sequence, so two conflicts in a row cannot target the same row.
   *
   * A refusal is answered by the row it already has. The decision identifier covers the natural
   * key only, so an identical typed refusal can be recognised without comparing content: when
   * the latest decision at this logical request and stage is already a block with the same
   * reason, the same checked rules, the same revision and the same scope, it is returned as a
   * replay instead of appending one row per repeated read or retry. A different refusal or a
   * changed revision still gets its own row.
   *
   * `reuse: false` is for a caller that already knows the candidate differs from the recorded one
   * — the keyed binding reported a conflict. Such an attempt is a new linked refusal, never the
   * earlier refusal for another candidate.
   */
  private async appendConflict(
    scope: GuardScope,
    request: ContentRecordRequest,
    settingsRevision: number,
    now: string,
    reason: GuardReasonCode,
    checkedRules?: readonly GuardReasonCode[],
    options: { readonly reuse?: boolean } = {},
  ): Promise<GuardEvaluation> {
    const latest = await scope.decisions.latest(request.companyId, request.logicalRequestId, request.stage);
    const rules = checkedRules ?? [reason];
    if (
      options.reuse !== false &&
      latest !== null &&
      latest.outcome === 'block' &&
      latest.winningRule === reason &&
      latest.settingsRevision === settingsRevision &&
      latest.direction === request.direction &&
      latest.channel === request.channel &&
      latest.actor.kind === request.actor.kind &&
      latest.caseId === request.caseId &&
      latest.messageId === request.messageId &&
      sameCodes(latest.checkedRules, rules)
    ) {
      return { decision: latest, replayed: true };
    }
    const sequence = Math.min(
      (latest?.evaluationSequence ?? (request.evaluationSequence ?? 1)) + 1,
      MAX_SEQUENCE,
    );
    const decision = blockDecision({
      companyId: request.companyId,
      logicalRequestId: request.logicalRequestId,
      evaluationSequence: sequence,
      stage: request.stage,
      direction: request.direction,
      ...(request.channel === undefined ? {} : { channel: request.channel }),
      actor: request.actor,
      ...(request.caseId === undefined ? {} : { caseId: request.caseId }),
      ...(request.messageId === undefined ? {} : { messageId: request.messageId }),
      ...(latest === null
        ? request.previousDecisionId === undefined
          ? {}
          : { previousDecisionId: request.previousDecisionId }
        : { previousDecisionId: latest.decisionId }),
      ...(request.businessDecisionId === undefined
        ? {}
        : { businessDecisionId: request.businessDecisionId }),
      settingsRevision,
      reason,
      occurredAt: now,
      checkedRules: checkedRules ?? [reason],
    });
    const appended = await this.append(scope, decision);
    if (appended.kind === 'conflict') throw new GuardConflictError('sequence_conflict');
    return { decision, replayed: false };
  }

  private async readSettings(
    scope: GuardScope,
    companyId: string,
    now: string,
    decisionInput: {
      companyId: string;
      logicalRequestId: string;
      evaluationSequence: number;
      stage: GuardStage;
      direction?: GuardDirection;
      channel?: Channel;
      actor: GuardActorRef;
      caseId?: string;
      messageId?: string;
      previousDecisionId?: string;
      businessDecisionId?: string;
      occurredAt: string;
    },
  ): Promise<{ kind: 'settings'; settings: ResolvedGuardSettings } | { kind: 'decision'; decision: GuardDecision }> {
    let active;
    try {
      active = await scope.settings.readActive(companyId);
    } catch {
      throw new GuardUnavailableError('settings_unavailable');
    }
    try {
      return { kind: 'settings', settings: resolveGuardSettings(active) };
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      // A malformed stored revision blocks; it never falls back to the default profile.
      const decision = blockDecision({
        ...decisionInput,
        settingsRevision: 0,
        reason: 'guard_settings_unavailable',
        occurredAt: now,
      });
      await this.append(scope, decision);
      return { kind: 'decision', decision };
    }
  }

  private async append(scope: GuardScope, decision: GuardDecision) {
    try {
      return await scope.decisions.append(decision);
    } catch {
      throw new GuardUnavailableError('decision_unavailable');
    }
  }

  /**
   * The recorded disposition for an equal replay, with its projection recovered.
   *
   * A checkpoint or a send intent carries the exact sanitized fields its decision admitted.
   * A decision with neither — one candidate field of a saved reply, for instance — has no
   * stored projection, so the same text is judged again under the recorded revision and the
   * result is accepted only when every recorded rule agrees with the decision that admitted
   * it. The comparison is exact: a different outcome, winning rule, rule list or match count
   * means the two are not the same candidate, and the replay stays projection-less so a
   * caller cannot publish a text this decision never admitted. Nothing is appended.
   */
  private async replayWithProjection(
    scope: GuardScope,
    decision: GuardDecision,
    policyInput: ContentPolicyInput,
    template?: GuardTemplateRef,
    projectionFields: readonly ContentProjectionField[] = [],
  ): Promise<GuardEvaluation> {
    const evaluation = await this.replayEvaluation(scope, decision);
    if (evaluation.fields !== undefined || decision.outcome === 'block') return evaluation;
    if (decision.settingsRevision !== policyInput.settings.revision) return evaluation;

    // The same aggregate the recording path took, over the body and every field it delivers:
    // a replay that carries a changed subsidiary value cannot agree with a decision that read
    // the recorded one.
    const recomputed = evaluateProjectionPolicy(policyInput, projectionFields);
    const agrees =
      recomputed.outcome === decision.outcome &&
      recomputed.winningRule === decision.winningRule &&
      sameCodes(recomputed.reasonCodes, decision.reasonCodes) &&
      sameCodes(recomputed.checkedRules, decision.checkedRules) &&
      JSON.stringify(recomputed.matchCounts) === JSON.stringify(decision.matchCounts);
    if (!agrees || recomputed.fields === undefined) return evaluation;
    return {
      ...evaluation,
      fields: {
        ...recomputed.fields,
        ...(template === undefined ? {} : { template }),
        ...(recomputed.values === undefined ? {} : { values: recomputed.values }),
      },
    };
  }

  /**
   * Load the recorded disposition for an equal replay.
   *
   * Only a checkpoint written by *this* admitted decision is returned. A blocked decision
   * never carries fields, so a block cannot be resumed as if its content had been admitted.
   *
   * The checkpoint also supplies the delivery facts the admission was taken for. A retry that
   * reached this point proved its own candidate equal to the recorded one, so it resumes the
   * originally admitted routing — sender, route, attachments, consent and references — instead
   * of building the downstream message from its own copy of the callback.
   */
  private async replayEvaluation(scope: GuardScope, decision: GuardDecision): Promise<GuardEvaluation> {
    if (decision.outcome === 'block') return { decision, replayed: true };
    const checkpoint = await scope.inbox.findByLogicalRequest(decision.companyId, decision.logicalRequestId);
    const intent = await scope.outbox.find(decision.companyId, decision.logicalRequestId);
    const linkedCheckpoint =
      checkpoint !== null && checkpoint.decisionId === decision.decisionId ? checkpoint : null;
    const linkedIntent =
      intent !== null && intent.decisionId === decision.decisionId ? intent : null;
    // The content document only: an intent's stored provider route is compared by the keyed
    // bindings and handed back with the won claim, never folded into the admitted projection a
    // replay reports.
    const fields =
      linkedCheckpoint?.fields ??
      (linkedIntent === null ? undefined : guardSanitizedFieldsOf(linkedIntent.fields));
    return {
      decision,
      replayed: true,
      ...(fields === undefined ? {} : { fields }),
      ...(linkedCheckpoint === null ? {} : { checkpointId: linkedCheckpoint.checkpointId }),
      ...(linkedCheckpoint === null ? {} : { intakeStatus: linkedCheckpoint.status }),
      ...(linkedCheckpoint?.messageId === undefined
        ? {}
        : { messageId: linkedCheckpoint.messageId }),
      ...(linkedCheckpoint?.deliveryFacts === undefined
        ? {}
        : { deliveryFacts: linkedCheckpoint.deliveryFacts }),
      ...(linkedIntent === null ? {} : { intentId: linkedIntent.intentId }),
    };
  }
}
