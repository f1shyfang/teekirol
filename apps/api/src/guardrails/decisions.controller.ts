import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Query,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import type { GuardDecision, GuardStage } from '@teekirol/shared-types';

import type { OperatorSession, OperatorSessionResolver } from '../approvals/ports.js';
import { OPERATOR_SESSION_RESOLVER } from '../approvals/tokens.js';
import { GuardDecisionReadService } from './read.service.js';
import { GUARD_DECISION_READ_SERVICE } from './tokens.js';

/**
 * Company-scoped decision ledger read.
 *
 * The response is the same bounded document the ledger stores: outcome, typed reasons, a
 * bounded unit and internal references. No message text, address, detector span, free-text
 * detail or checkpoint content is served. Results are paginated with a stable cursor.
 */

interface IngressRequest {
  readonly headers: Record<string, string | string[] | undefined>;
  readonly method: string;
  readonly url: string;
}

const GUARD_READ_ROLE = 'policy_admin';
const STAGES: readonly GuardStage[] = [
  'intake',
  'preparation',
  'effect_claim',
  'legacy_projection',
  'verification_reserve',
  'verification_settle',
  'verification_refuse',
];

@Controller('guard-decisions')
export class GuardDecisionController {
  constructor(
    @Inject(GUARD_DECISION_READ_SERVICE) private readonly reads: GuardDecisionReadService,
    @Inject(OPERATOR_SESSION_RESOLVER) private readonly sessions: OperatorSessionResolver,
  ) {}

  @Get()
  async list(
    @Req() request: IngressRequest,
    @Query('caseId') caseId?: string,
    @Query('stage') stage?: string,
    @Query('limit') rawLimit?: string,
    @Query('cursor') cursor?: string,
  ): Promise<{ decisions: readonly GuardDecision[]; nextCursor?: string }> {
    const session = await this.requireReader(request);
    if (stage !== undefined && !STAGES.includes(stage as GuardStage)) {
      throw new BadRequestException({ code: 'invalid_stage' });
    }
    let limit: number | undefined;
    if (rawLimit !== undefined) {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
        throw new BadRequestException({ code: 'invalid_limit' });
      }
      limit = parsed;
    }
    return this.reads.list(session.actor.companyId, {
      ...(caseId === undefined ? {} : { caseId }),
      ...(stage === undefined ? {} : { stage: stage as GuardStage }),
      ...(limit === undefined ? {} : { limit }),
      ...(cursor === undefined ? {} : { cursor }),
    });
  }

  private async requireReader(request: IngressRequest): Promise<OperatorSession> {
    const session = await this.sessions.resolve({
      headers: request.headers,
      method: request.method,
      path: request.url,
    });
    if (session === null) throw new UnauthorizedException({ code: 'operator_authentication_required' });
    if (session.role !== GUARD_READ_ROLE) {
      throw new ForbiddenException({ code: 'guard_read_role_required' });
    }
    return session;
  }
}
