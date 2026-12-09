import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Query,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { ParkedDispatch } from '@teekirol/guardrails';
import type { Channel } from '@teekirol/shared-types';

import type { OperatorSession, OperatorSessionResolver } from '../approvals/ports.js';
import { OPERATOR_SESSION_RESOLVER } from '../approvals/tokens.js';
import { GuardDispatchReviewService } from './dispatch-review.service.js';
import { GUARD_DISPATCH_REVIEW_SERVICE } from './tokens.js';

/**
 * Company-scoped lookup of dispatch attempts whose provider outcome is unknown.
 *
 * This is the manual review surface that follows an unknown send: the company comes only from
 * the authenticated operator session, the role must be the guard review role, and a query
 * parameter cannot select another tenant. Every row is an opaque reference with its status and
 * designation — `unknown_outcome` for a live claim, `claim_expired` for a lease that ran out —
 * and none of them is presented as a definite send, a definite failure or a resend. A read that
 * cannot be served answers `503` with a typed code rather than an empty page, so an operator
 * never reads "nothing parked" from an unavailable ledger.
 */

interface IngressRequest {
  readonly headers: Record<string, string | string[] | undefined>;
  readonly method: string;
  readonly url: string;
}

const GUARD_REVIEW_ROLE = 'policy_admin';
const CHANNELS: readonly Channel[] = ['web_chat', 'email', 'sms', 'voice', 'whatsapp'];

@Controller('guard-dispatches')
export class GuardDispatchController {
  constructor(
    @Inject(GUARD_DISPATCH_REVIEW_SERVICE) private readonly dispatches: GuardDispatchReviewService,
    @Inject(OPERATOR_SESSION_RESOLVER) private readonly sessions: OperatorSessionResolver,
  ) {}

  @Get()
  async list(
    @Req() request: IngressRequest,
    @Query('channel') channel?: string,
    @Query('limit') rawLimit?: string,
  ): Promise<{ dispatches: readonly ParkedDispatch[] }> {
    const session = await this.requireReviewer(request);
    if (channel !== undefined && !CHANNELS.includes(channel as Channel)) {
      throw new BadRequestException({ code: 'invalid_channel' });
    }
    let limit: number | undefined;
    if (rawLimit !== undefined) {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
        throw new BadRequestException({ code: 'invalid_limit' });
      }
      limit = parsed;
    }
    try {
      return await this.dispatches.list(session.actor.companyId, {
        ...(channel === undefined ? {} : { channel: channel as Channel }),
        ...(limit === undefined ? {} : { limit }),
      });
    } catch {
      // The parked set could not be read. An empty page would be read as "nothing is waiting",
      // which is the one answer this surface must never give for an unavailable ledger.
      throw new ServiceUnavailableException({ code: 'guard_dispatches_unavailable' });
    }
  }

  private async requireReviewer(request: IngressRequest): Promise<OperatorSession> {
    const session = await this.sessions.resolve({
      headers: request.headers,
      method: request.method,
      path: request.url,
    });
    if (session === null) {
      throw new UnauthorizedException({ code: 'operator_authentication_required' });
    }
    if (session.role !== GUARD_REVIEW_ROLE) {
      throw new ForbiddenException({ code: 'guard_review_role_required' });
    }
    return session;
  }
}
