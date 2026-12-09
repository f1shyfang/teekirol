import {
  GUARD_DETECTOR_RELEASE,
  checkedProjectionSchema,
  type ActionKind,
  type Channel,
  type ChannelAddress,
  type CheckedProjection,
  type GuardDecision,
  type GuardDirection,
  type GuardReasonCode,
  type GuardSanitizedFields,
  type GuardStage,
} from '@teekirol/shared-types';

import { keyedDigest, outboxBindingDigest, replayFingerprint, type GuardFingerprintKey } from './binding.js';
import {
  checkQuoteBinding,
  checkStoredQuoteBinding,
  evaluateBookingChange,
  type BookingGuardInput,
  type BookingGuardResult,
} from './booking.js';
import { evaluateChallengeUse, type ChallengeUseOutcome } from './challenge.js';
import {
  evaluateContentPolicy,
  type ContentEndpointLimits,
  type ContentPolicyInput,
} from './content.js';
import { containsConfiguredProof } from './detectors.js';
import { buildGuardDecision, type GuardActorRef } from './decision.js';
import type { GuardClock, GuardIdSource, GuardIntentRecord, GuardScope, GuardUnitOfWork } from './ports.js';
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
  };
  readonly outbox?: {
    readonly channel: Channel;
    readonly recipient: ChannelAddress;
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
  readonly effects?: ContentEffects;
}

export interface GuardEvaluation {
  readonly decision: GuardDecision;
  readonly replayed: boolean;
  readonly fields?: GuardSanitizedFields;
  readonly projection?: CheckedProjection;
  readonly checkpointId?: string;
  readonly intentId?: string;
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

export class GuardDecisionService {
  constructor(private readonly deps: GuardServiceDependencies) {}

  /** Tenant-scoped, stably paginated decision read for an authorized reader. */
  async readDecisions(
    companyId: string,
    query: { caseId?: string; stage?: GuardStage; limit?: number; cursor?: string } = {},
  ) {
    return this.deps.store.transaction(companyId, (scope) =>
      scope.decisions.list(companyId, {
        ...(query.caseId === undefined ? {} : { caseId: query.caseId }),
        ...(query.stage === undefined ? {} : { stage: query.stage }),
        ...(query.limit === undefined ? {} : { limit: query.limit }),
        ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      }),
    );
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

  async evaluateContent(request: ContentRecordRequest): Promise<GuardEvaluation> {
    return this.deps.store.transaction(request.companyId, (scope) =>
      this.evaluateContentWithin(scope, request),
    );
  }

  /**
   * The same evaluation inside a transaction the caller already owns.
   *
   * A writer that must persist the decision together with the row it admits — the transcript
   * reply, for example — cannot open a second transaction around it. It passes its own scope
   * so the decision, the intent and the admitted content commit or roll back as one.
   */
  async evaluateContentWithin(
    scope: GuardScope,
    request: ContentRecordRequest,
  ): Promise<GuardEvaluation> {
      const now = this.deps.clock.now();
      const sequence = request.evaluationSequence ?? 1;
      const stage = request.stage;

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
        this.replayWithProjection(scope, original, policyInput);

      const prior = await scope.decisions.find(request.companyId, request.logicalRequestId, stage, sequence);
      const effects = request.effects;
      const hasEffect = effects?.inbox !== undefined || effects?.outbox !== undefined;
      const fingerprintEffect = effects?.fingerprint;

      // A generic candidate that carries a configured synthetic proof is refused before any
      // keyed binding exists: the proof must never enter a fingerprint, and no generic turn
      // may consume a verification answer. The refusal is the only disposition recorded.
      const proofPresent =
        containsConfiguredProof(request.text, request.configuredProofs) ||
        (request.subject !== undefined &&
          containsConfiguredProof(request.subject, request.configuredProofs));
      if (proofPresent) {
        return this.appendConflict(scope, request, settings.revision, now, 'verification_secret', [
          'verification_secret',
        ]);
      }

      // ------------------------------------------------------- settle preconditions
      let fingerprint: string | undefined;
      if (fingerprintEffect !== undefined) {
        fingerprint = replayFingerprint(
          fingerprintEffect.scope,
          {
            companyId: request.companyId,
            logicalRequestId: request.logicalRequestId,
            stage,
            direction: request.direction,
            text: request.text,
            ...(request.subject === undefined ? {} : { subject: request.subject }),
          },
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
          return this.appendConflict(scope, request, settings.revision, now, 'replay_conflict');
        }
        if (claim.kind === 'equal') {
          const original = await scope.decisions.find(
            request.companyId,
            claim.row.logicalRequestId,
            claim.row.stage,
            claim.row.evaluationSequence,
          );
          if (original !== null) return replay(original);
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

      if (effects?.inbox !== undefined) {
        const existing = await scope.inbox.find(
          request.companyId,
          effects.inbox.channel,
          effects.inbox.deliveryRef,
        );
        if (existing !== null && existing.logicalRequestId !== request.logicalRequestId) {
          return this.appendConflict(scope, request, settings.revision, now, 'replay_conflict');
        }
        if (existing !== null) {
          // Resume only a checkpoint this conversation actually admitted.
          const original = await scope.decisions.findById(request.companyId, existing.decisionId);
          if (original === null) {
            return this.appendConflict(scope, request, settings.revision, now, 'replay_conflict');
          }
          return replay(original);
        }
      }
      if (effects?.outbox !== undefined) {
        const existing = await scope.outbox.find(request.companyId, request.logicalRequestId);
        if (existing !== null) {
          const original = await scope.decisions.findById(request.companyId, existing.decisionId);
          if (original === null) {
            return this.appendConflict(scope, request, settings.revision, now, 'replay_conflict');
          }
          return replay(original);
        }
      }

      // --------------------------------------------------------------------- decide
      const policy = evaluateContentPolicy(policyInput);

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
        ...(fingerprint === undefined ? {} : { idBinding: fingerprint }),
      });

      const appendResult = await this.append(scope, decision);
      if (appendResult.kind === 'conflict') {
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

      if (!hasEffect || effects === undefined || fingerprint === undefined) {
        return { decision, replayed: false, fields: policy.fields };
      }

      const bindingKey = effects.fingerprint?.key;
      if (bindingKey === undefined) throw new GuardKeyRequiredError();
      const bindingDigest = keyedDigest(
        {
          fields: policy.fields,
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
        fields: policy.fields,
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
          fields: policy.fields,
          bindingDigest,
          createdAt: now,
        });
        if (stored.kind === 'conflict') throw new GuardConflictError('effect_conflict');
      }
      if (effects.outbox !== undefined) {
        intentId = this.deps.ids.next('intent');
        const stored = await scope.outbox.put({
          intentId,
          companyId: request.companyId,
          logicalRequestId: request.logicalRequestId,
          channel: effects.outbox.channel,
          recipient: effects.outbox.recipient,
          settingsRevision: settings.revision,
          decisionId: decision.decisionId,
          fields: policy.fields,
          // Bound to the exact scope as well as the exact fields, so the claim can prove both
          // before any provider I/O.
          bindingDigest: outboxBindingDigest(
            {
              companyId: request.companyId,
              logicalRequestId: request.logicalRequestId,
              channel: effects.outbox.channel,
              recipient: effects.outbox.recipient,
              decisionId: decision.decisionId,
              fields: policy.fields,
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
        fields: policy.fields,
        projection,
        ...(checkpointId === undefined ? {} : { checkpointId }),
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
   */
  async recordRefusal(request: RefusalRecordRequest): Promise<GuardEvaluation> {
    const now = request.occurredAt ?? this.deps.clock.now();
    const sequence = request.evaluationSequence ?? 1;

    return this.deps.store.transaction(request.companyId, async (scope) => {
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
    });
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
      const fence = (reason: GuardReasonCode, settingsRevision: number): Promise<ClaimIntentResult> =>
        this.fenceClaim(scope, intent, reason, settingsRevision, now);

      // No key means the binding cannot be verified, and an unverifiable intent is never sent.
      if (request.key === undefined) return fence('guard_key_missing', intent.settingsRevision);
      const expected = outboxBindingDigest(
        {
          companyId: intent.companyId,
          logicalRequestId: intent.logicalRequestId,
          channel: intent.channel,
          recipient: intent.recipient,
          decisionId: intent.decisionId,
          fields: intent.fields,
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
        return fence('authority_missing', intent.settingsRevision);
      }

      // Read the revision that governs this attempt under the publication lock. The fence is
      // taken before the read, so the publisher either committed before this transaction or
      // waits for it; the claim below therefore cannot be admitted under a superseded policy.
      await scope.settings.fence(request.companyId);
      const settings = resolveGuardSettings(await scope.settings.readActive(request.companyId));
      if (settings.revision !== intent.settingsRevision) {
        return fence('authority_missing', settings.revision);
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
  ): Promise<ClaimIntentResult> {
    const latest = await scope.decisions.latest(intent.companyId, intent.logicalRequestId, 'effect_claim');
    const decision = buildGuardDecision({
      companyId: intent.companyId,
      logicalRequestId: intent.logicalRequestId,
      evaluationSequence: latest === null ? 1 : Math.min(latest.evaluationSequence + 1, MAX_SEQUENCE),
      stage: 'effect_claim',
      channel: intent.channel,
      actor: { kind: 'automation' },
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
   * Append a block as the only disposition for this evaluation.
   *
   * A conflict block is linked to the decision it contradicts (`previousDecisionId`) and takes
   * a transactionally assigned sequence, so two conflicts in a row cannot target the same row.
   */
  private async appendConflict(
    scope: GuardScope,
    request: ContentRecordRequest,
    settingsRevision: number,
    now: string,
    reason: GuardReasonCode,
    checkedRules?: readonly GuardReasonCode[],
  ): Promise<GuardEvaluation> {
    const latest = await scope.decisions.latest(request.companyId, request.logicalRequestId, request.stage);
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
  ): Promise<GuardEvaluation> {
    const evaluation = await this.replayEvaluation(scope, decision);
    if (evaluation.fields !== undefined || decision.outcome === 'block') return evaluation;
    if (decision.settingsRevision !== policyInput.settings.revision) return evaluation;

    const recomputed = evaluateContentPolicy(policyInput);
    const agrees =
      recomputed.outcome === decision.outcome &&
      recomputed.winningRule === decision.winningRule &&
      sameCodes(recomputed.reasonCodes, decision.reasonCodes) &&
      sameCodes(recomputed.checkedRules, decision.checkedRules) &&
      JSON.stringify(recomputed.matchCounts) === JSON.stringify(decision.matchCounts);
    if (!agrees || recomputed.fields === undefined) return evaluation;
    return { ...evaluation, fields: recomputed.fields };
  }

  /**
   * Load the recorded disposition for an equal replay.
   *
   * Only a checkpoint written by *this* admitted decision is returned. A blocked decision
   * never carries fields, so a block cannot be resumed as if its content had been admitted.
   */
  private async replayEvaluation(scope: GuardScope, decision: GuardDecision): Promise<GuardEvaluation> {
    if (decision.outcome === 'block') return { decision, replayed: true };
    const checkpoint = await scope.inbox.findByLogicalRequest(decision.companyId, decision.logicalRequestId);
    const intent = await scope.outbox.find(decision.companyId, decision.logicalRequestId);
    const linkedCheckpoint =
      checkpoint !== null && checkpoint.decisionId === decision.decisionId ? checkpoint : null;
    const linkedIntent =
      intent !== null && intent.decisionId === decision.decisionId ? intent : null;
    const fields = linkedCheckpoint?.fields ?? linkedIntent?.fields;
    return {
      decision,
      replayed: true,
      ...(fields === undefined ? {} : { fields }),
      ...(linkedCheckpoint === null ? {} : { checkpointId: linkedCheckpoint.checkpointId }),
      ...(linkedIntent === null ? {} : { intentId: linkedIntent.intentId }),
    };
  }
}
