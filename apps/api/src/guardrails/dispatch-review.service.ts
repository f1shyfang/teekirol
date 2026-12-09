import type { GuardDecisionService, ParkedDispatch } from '@teekirol/guardrails';
import type { Channel } from '@teekirol/shared-types';

/**
 * Role-authorized, tenant-scoped lookup of dispatch attempts with an unknown outcome.
 *
 * The rows are the ones the guard records as parked: a claimed intent whose provider answer is
 * not known. Each carries opaque references, the channel, the policy revision and the claim
 * timestamps plus the designation the guard derived — a live claim is `unknown_outcome` and a
 * lease that ran out is `claim_expired` — so an operator can tell them apart without either
 * being read as a confirmed send or a confirmed failure. Nothing here resolves a recipient, a
 * body or a projected field, and nothing here offers a resend: an expired claim stays exactly
 * as fenced as a live one.
 */

export interface GuardDispatchReviewQuery {
  readonly channel?: Channel;
  readonly limit?: number;
}

export interface GuardDispatchReviewPage {
  readonly dispatches: readonly ParkedDispatch[];
}

export class GuardDispatchReviewService {
  constructor(private readonly dispatches: GuardDecisionService) {}

  async list(companyId: string, query: GuardDispatchReviewQuery): Promise<GuardDispatchReviewPage> {
    const dispatches = await this.dispatches.readParkedDispatches(companyId, {
      ...(query.channel === undefined ? {} : { channel: query.channel }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
    });
    return { dispatches };
  }
}
