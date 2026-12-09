import { buildGuardDecision } from '@teekirol/guardrails';
import type { GuardDecision, GuardStage } from '@teekirol/shared-types';
import type { DispatchRefusalAppend, DispatchRefusalInput } from '@teekirol/workflow-engine';

/**
 * The gate result for a dispatch the business gate refused.
 *
 * A business disposition keeps its own records — the `PolicyDecisionRecord` that authorized or
 * denied the action, and the approval bound to it — and this is the platform's separate, typed
 * record of what happened to the effect: the attempt was stopped, at which rule, under which
 * settings revision, for which proposal and operation, linked back to that business decision.
 *
 * It is content-free by construction. The decisive fact is one bounded reason code from the
 * shared enum; there is no detail, no provider answer, no approval note and no business prose,
 * so nothing that a reader could not already see in a typed record can reach the ledger.
 *
 * The stage is the effect claim: that is the question this record answers, and the ledger's
 * unique scope (company, logical request, stage, evaluation sequence) then gives one decision
 * per evaluation of one operation. The platform effect gate keeps the same stage, so it
 * continues this sequence rather than starting a second one for the same attempt.
 */
const DISPATCH_REFUSAL_STAGE: GuardStage = 'effect_claim';

/** The slice of the guard decision ledger this module needs, in the dispatch transaction. */
export interface GuardDecisionLedgerPort {
  latest(companyId: string, logicalRequestId: string, stage: GuardStage): Promise<GuardDecision | null>;
  append(decision: GuardDecision): Promise<{ readonly kind: 'appended' | 'duplicate' | 'conflict' }>;
}

export interface DispatchRefusalRecordInput extends DispatchRefusalInput {
  /** The settings revision in force inside the transaction that refused the dispatch. */
  readonly settingsRevision: number;
}

/**
 * Append one refusal decision, continuing the operation's evaluation sequence at that stage.
 *
 * The identifier is derived by `buildGuardDecision` from the natural key alone, so a repeated
 * attempt to record the same refusal at the same sequence produces the same identifier and the
 * ledger answers `duplicate` rather than appending a second row. `previousDecisionId` links the
 * new record to the latest decision already recorded for this operation — the earlier refusal
 * or the platform effect claim — and `businessDecisionId` links it to the business decision the
 * dispatch was evaluated against. Both are opaque internal references.
 */
export async function appendDispatchRefusal(
  decisions: GuardDecisionLedgerPort,
  input: DispatchRefusalRecordInput,
): Promise<DispatchRefusalAppend> {
  const latest = await decisions.latest(input.companyId, input.operationId, DISPATCH_REFUSAL_STAGE);
  const decision = buildGuardDecision({
    companyId: input.companyId,
    logicalRequestId: input.operationId,
    evaluationSequence: (latest?.evaluationSequence ?? 0) + 1,
    stage: DISPATCH_REFUSAL_STAGE,
    action: input.action,
    actor: { kind: 'automation' },
    caseId: input.caseId,
    proposalId: input.proposalId,
    operationId: input.operationId,
    ...(latest === null ? {} : { previousDecisionId: latest.decisionId }),
    ...(input.businessDecisionId === undefined ? {} : { businessDecisionId: input.businessDecisionId }),
    settingsRevision: input.settingsRevision,
    outcome: 'block',
    winningRule: input.reasonCode,
    reasonCodes: [input.reasonCode],
    checkedRules: [input.reasonCode],
    occurredAt: input.occurredAt,
  });

  const appended = await decisions.append(decision);
  if (appended.kind === 'conflict') return { kind: 'conflict' };
  return { kind: appended.kind, decisionId: decision.decisionId };
}
