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
 * The identifier is derived from the binding fields, so replaying the same evaluation in
 * another process yields the same decision. Nothing here accepts text, an address, a
 * detector span or a free-text explanation: the record can only carry bounded typed
 * outcomes and internal references.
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
  /**
   * Optional keyed binding of the evaluated input. It participates only in the derived
   * identifier, never in the stored document, so different content at the same sequence
   * cannot reuse an earlier decision's identifier.
   */
  readonly idBinding?: string;
}

function optional<T>(value: T | undefined, key: string): Record<string, T> {
  return value === undefined ? {} : ({ [key]: value } as Record<string, T>);
}

export function buildGuardDecision(input: GuardDecisionInput): GuardDecision {
  const reasonCodes = [...new Set(input.reasonCodes)].slice(0, 20);
  const checkedRules = [...new Set(input.checkedRules)].slice(0, 40);
  const decisionId = deterministicGuardId('guard-decision', [
    input.companyId,
    input.logicalRequestId,
    input.stage,
    String(input.evaluationSequence),
    input.outcome,
    reasonCodes.join(','),
    input.idBinding ?? '',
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
