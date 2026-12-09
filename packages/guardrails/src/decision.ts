import {
  CONTRACT_VERSION,
  GUARD_RULESET_RELEASE,
  GUARD_SCHEMA_VERSION,
  guardDecisionSchema,
  type GuardActorKind,
  type GuardDecision,
  type GuardDirection,
  type GuardMatchCount,
  type GuardOutcome,
  type GuardReasonCode,
  type GuardRuleUnit,
  type GuardStage,
  type GuardDetectorRelease,
  type ActionKind,
  type Channel,
} from '@teekirol/shared-types';

import { deterministicGuardId } from './ids.js';

/**
 * Build one guard decision.
 *
 * The identifier is derived from the *natural key only*: the company, the logical request,
 * the stage and the evaluation sequence. Those four values are already the ledger's
 * uniqueness constraint, so one stored row exists per key and a replay in another process
 * yields the same identifier. The outcome, the winning rule, the reason codes and, above
 * all, any derivative of the candidate content are deliberately absent:
 *
 * - an identifier never carries a digest of the text, a keyed fingerprint of it, or anything
 *   else from which a candidate could be guessed or confirmed by comparison;
 * - two attempts at the same slot therefore produce the same identifier, and equality of the
 *   content they carried is established by the restricted keyed fingerprint and by exact
 *   typed agreement with the recorded decision, never by the identifier itself;
 * - a refusal that follows a recorded decision takes the next sequence, so it can be its own
 *   row without changing the identifier scheme.
 *
 * Nothing here accepts text, an address, a detector span or a free-text explanation: the
 * record can only carry bounded typed outcomes and internal references.
 */

export interface GuardActorRef {
  readonly kind: GuardActorKind;
  readonly actorId?: string;
}

export interface GuardDecisionInput {
  readonly companyId: string;
  readonly logicalRequestId: string;
  readonly evaluationSequence: number;
  readonly stage: GuardStage;
  readonly direction?: GuardDirection;
  readonly action?: ActionKind;
  readonly channel?: Channel;
  readonly actor: GuardActorRef;
  readonly caseId?: string;
  readonly messageId?: string;
  readonly proposalId?: string;
  readonly operationId?: string;
  readonly previousDecisionId?: string;
  readonly settingsRevision: number;
  readonly detectorRelease?: GuardDetectorRelease;
  readonly businessDecisionId?: string;
  readonly outcome: GuardOutcome;
  readonly winningRule?: GuardReasonCode;
  readonly reasonCodes: readonly GuardReasonCode[];
  readonly checkedRules: readonly GuardReasonCode[];
  readonly matchCounts?: readonly GuardMatchCount[];
  readonly ruleUnit?: GuardRuleUnit;
  readonly occurredAt: string;
}

function optional<T>(value: T | undefined, key: string): Record<string, T> {
  return value === undefined ? {} : ({ [key]: value } as Record<string, T>);
}

export function buildGuardDecision(input: GuardDecisionInput): GuardDecision {
  const reasonCodes = [...new Set(input.reasonCodes)].slice(0, 20);
  const checkedRules = [...new Set(input.checkedRules)].slice(0, 40);
  // The natural key only. See the note above: nothing about the candidate, its outcome or a
  // fingerprint of it may reach this identifier.
  const decisionId = deterministicGuardId('guard-decision', [
    input.companyId,
    input.logicalRequestId,
    input.stage,
    String(input.evaluationSequence),
  ]);

  return guardDecisionSchema.parse({
    contractVersion: CONTRACT_VERSION,
    schemaVersion: GUARD_SCHEMA_VERSION,
    decisionId,
    companyId: input.companyId,
    logicalRequestId: input.logicalRequestId,
    evaluationSequence: input.evaluationSequence,
    stage: input.stage,
    ...optional(input.direction, 'direction'),
    ...optional(input.action, 'action'),
    ...optional(input.channel, 'channel'),
    actor: {
      kind: input.actor.kind,
      ...optional(input.actor.actorId, 'actorId'),
    },
    ...optional(input.caseId, 'caseId'),
    ...optional(input.messageId, 'messageId'),
    ...optional(input.proposalId, 'proposalId'),
    ...optional(input.operationId, 'operationId'),
    ...optional(input.previousDecisionId, 'previousDecisionId'),
    settingsRevision: input.settingsRevision,
    rulesetRelease: GUARD_RULESET_RELEASE,
    ...optional(input.detectorRelease, 'detectorRelease'),
    ...optional(input.businessDecisionId, 'businessDecisionId'),
    outcome: input.outcome,
    ...optional(input.winningRule, 'winningRule'),
    reasonCodes,
    checkedRules,
    matchCounts: (input.matchCounts ?? []).slice(0, 8),
    ...optional(input.ruleUnit, 'ruleUnit'),
    occurredAt: input.occurredAt,
  });
}
