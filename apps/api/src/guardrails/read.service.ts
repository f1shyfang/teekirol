import type { GuardDecisionService } from '@teekirol/guardrails';
import type { GuardDecision, GuardStage } from '@teekirol/shared-types';

/**
 * Role-authorized, tenant-scoped decision read.
 *
 * The read returns only the bounded decision documents. It never joins to a message, an
 * address or a checkpoint: sanitized content stays in the restricted store and is never
 * served from here. Pagination is a stable `(occurredAt, decisionId)` cursor.
 */

export interface GuardDecisionReadQuery {
  readonly caseId?: string;
  readonly stage?: GuardStage;
  readonly limit?: number;
  readonly cursor?: string;
}

export class GuardDecisionReadService {
  constructor(private readonly decisions: GuardDecisionService) {}

  async list(
    companyId: string,
    query: GuardDecisionReadQuery,
  ): Promise<{ decisions: readonly GuardDecision[]; nextCursor?: string }> {
    return this.decisions.readDecisions(companyId, {
      ...(query.caseId === undefined ? {} : { caseId: query.caseId }),
      ...(query.stage === undefined ? {} : { stage: query.stage }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    });
  }
}
