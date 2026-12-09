import { Controller, Get, HttpException, Inject, Param, Post, Query, Req } from '@nestjs/common';

import type { AuthenticatedActor } from '@teekirol/shared-types';

import {
  OPERATIONS_SERVICE,
  type OperationsService,
} from './operations.service.js';
import type { AttentionItem, OperationView, OperationsHttpRequest, OperationsOutcome } from './operations.types.js';

/**
 * Operator-facing operation routes.
 *
 * J owns the module that registers this controller and the guard that attaches `actor` to
 * the request from the company-scoped session. Nothing here authorises a write: the only
 * mutating calls are a provider lookup and a recovery pass that cannot re-dispatch.
 */
@Controller('operations')
export class OperationsController {
  constructor(@Inject(OPERATIONS_SERVICE) private readonly operations: OperationsService) {}

  /** Operations that need a human: unknown outcomes and interrupted dispatches. */
  @Get('attention')
  async attention(
    @Req() request: OperationsHttpRequest,
    @Query('limit') limit?: string,
  ): Promise<AttentionItem[]> {
    const actor = actorFromRequest(request);
    const parsed = limit === undefined ? undefined : Number.parseInt(limit, 10);
    const outcome = await this.operations.listNeedingAttention(
      actor,
      parsed !== undefined && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined,
    );
    return unwrap(outcome);
  }

  @Get(':operationId')
  async describe(
    @Req() request: OperationsHttpRequest,
    @Param('operationId') operationId: string,
  ): Promise<OperationView> {
    const actor = actorFromRequest(request);
    return unwrap(await this.operations.describe(actor, operationId));
  }

  /** Resolve an ambiguous outcome through the connector's lookup. */
  @Post(':operationId/reconcile')
  async reconcile(
    @Req() request: OperationsHttpRequest,
    @Param('operationId') operationId: string,
  ): Promise<OperationView> {
    const actor = actorFromRequest(request);
    return unwrap(await this.operations.reconcile(actor, operationId));
  }

  /** Reconcile an interrupted operation without re-dispatching it. */
  @Post(':operationId/recovery')
  async recover(
    @Req() request: OperationsHttpRequest,
    @Param('operationId') operationId: string,
  ): Promise<OperationView> {
    const actor = actorFromRequest(request);
    return unwrap(await this.operations.recover(actor, operationId));
  }
}

/** The transport guard J owns must attach the authenticated actor. */
export function actorFromRequest(request: OperationsHttpRequest): AuthenticatedActor {
  if (request.actor === undefined) {
    throw new HttpException('an authenticated actor is required', 401);
  }
  return request.actor;
}

/** Turn a service outcome into a response or an HTTP refusal. */
export function unwrap<T>(outcome: OperationsOutcome<T>): T {
  if (!outcome.ok) throw new HttpException(outcome.reason, outcome.status);
  return outcome.value;
}
