import { ServiceUnavailableException } from '@nestjs/common';
import {
  GuardIdentifierAliasMissingError,
  type GuardDecisionService,
} from '@teekirol/guardrails';
import type { GuardDecision, GuardStage } from '@teekirol/shared-types';

/**
 * Role-authorized, tenant-scoped decision read.
 *
 * The read returns only the bounded decision documents. It never joins to a message, an
 * address or a checkpoint: sanitized content stays in the restricted store and is never
 * served from here. Pagination is a stable `(occurredAt, decisionId)` cursor.
 *
 * Identifiers are the outward ones. A decision recorded before every identifier was content-free
 * is served through its alias; when an affected row has no alias the read fails closed with a
 * retryable unavailability rather than publishing the stored identifier.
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
    try {
      return await this.decisions.readDecisions(companyId, {
        ...(query.caseId === undefined ? {} : { caseId: query.caseId }),
        ...(query.stage === undefined ? {} : { stage: query.stage }),
        ...(query.limit === undefined ? {} : { limit: query.limit }),
        ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      });
    } catch (error) {
      if (error instanceof GuardIdentifierAliasMissingError) {
        // The mapping is missing, so no page can be served without exposing a stored identifier.
        throw new ServiceUnavailableException({ code: 'guard_identifier_unavailable' });
      }
      throw error;
    }
  }
}
