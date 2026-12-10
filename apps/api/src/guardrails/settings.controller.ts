import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Inject,
  Put,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { GuardSettingsError, type GuardSettingsPublishResult } from '@teekirol/guardrails';
import type { GuardSettingsRevision } from '@teekirol/shared-types';

import type { OperatorSession, OperatorSessionResolver } from '../approvals/ports.js';
import { OPERATOR_SESSION_RESOLVER } from '../approvals/tokens.js';
import { GuardSettingsService } from './settings.service.js';
import { GUARD_SETTINGS_SERVICE } from './tokens.js';

/**
 * Company-scoped guard settings administration.
 *
 * Reads and publication both require an authenticated operator whose session names the
 * company and the `policy_admin` role. The company is taken only from that session: a body,
 * query parameter or header cannot select another tenant. A subsequent revision is a
 * compare-and-swap; a losing publication answers `409` and changes nothing.
 *
 * A dedicated read-only compliance role is an owner decision for a later pass; today the
 * existing `policy_admin` role covers both reading the revision history and the decision
 * ledger.
 */

interface IngressRequest {
  readonly headers: Record<string, string | string[] | undefined>;
  readonly method: string;
  readonly url: string;
}

const GUARD_ADMIN_ROLE = 'policy_admin';

/**
 * The exact top-level shape a publication may carry.
 *
 * A field that is not one of these is refused rather than ignored: a silently dropped field is
 * how a caller believes it changed something it did not, and a permissive body is how an
 * unknown field becomes tomorrow's unintended setting.
 */
const PUBLISH_BODY_KEYS = new Set(['expectedRevision', 'limits', 'pii']);

@Controller('guard-settings')
export class GuardSettingsController {
  constructor(
    @Inject(GUARD_SETTINGS_SERVICE) private readonly settings: GuardSettingsService,
    @Inject(OPERATOR_SESSION_RESOLVER) private readonly sessions: OperatorSessionResolver,
  ) {}

  @Get()
  async read(@Req() request: IngressRequest): Promise<{
    active: GuardSettingsRevision | null;
    revisions: readonly GuardSettingsRevision[];
  }> {
    const session = await this.requireAdministrator(request);
    const companyId = session.actor.companyId;
    return {
      active: await this.settings.active(companyId),
      revisions: await this.settings.revisions(companyId),
    };
  }

  @Put('versions')
  @HttpCode(200)
  async publish(
    @Req() request: IngressRequest,
    @Body() body: Record<string, unknown>,
  ): Promise<{ outcome: 'published' | 'duplicate'; revision: GuardSettingsRevision }> {
    const session = await this.requireAdministrator(request);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException({ code: 'invalid_request_shape' });
    }
    const unexpected = Object.keys(body).filter((key) => !PUBLISH_BODY_KEYS.has(key));
    if (unexpected.length > 0) {
      // The names are bounded field identifiers, never the submitted values.
      throw new BadRequestException({
        code: 'invalid_request_shape',
        fields: unexpected.sort().slice(0, 8),
      });
    }
    if (!Object.hasOwn(body, 'expectedRevision')) {
      throw new BadRequestException({ code: 'invalid_expected_revision' });
    }
    const expected = body.expectedRevision;
    // A first publication is the only case where the expected revision may be absent, and it
    // must be explicit: `null` says "I observed no revision", which the store's compare-and-swap
    // then has to agree with.
    if (
      !(
        expected === null ||
        (typeof expected === 'number' &&
          Number.isInteger(expected) &&
          expected >= 1 &&
          expected <= 1_000_000)
      )
    ) {
      throw new BadRequestException({ code: 'invalid_expected_revision' });
    }
    if (body.limits === null || typeof body.limits !== 'object' || Array.isArray(body.limits)) {
      throw new BadRequestException({ code: 'invalid_limits' });
    }
    if (!Array.isArray(body.pii)) throw new BadRequestException({ code: 'invalid_pii' });

    let result: GuardSettingsPublishResult;
    try {
      result = await this.settings.publish({
        companyId: session.actor.companyId,
        expectedRevision: expected as number | null,
        actorId: session.actor.actorId,
        limits: body.limits as GuardSettingsRevision['limits'],
        pii: body.pii as GuardSettingsRevision['pii'],
      });
    } catch (error) {
      if (error instanceof GuardSettingsError) {
        throw new BadRequestException({ code: error.code, detail: error.message });
      }
      throw error;
    }

    if (result.kind === 'conflict') {
      throw new ConflictException({ code: 'revision_conflict', currentRevision: result.currentRevision });
    }
    return { outcome: result.kind, revision: result.revision };
  }

  private async requireAdministrator(request: IngressRequest): Promise<OperatorSession> {
    const session = await this.sessions.resolve({
      headers: request.headers,
      method: request.method,
      path: request.url,
    });
    if (session === null) throw new UnauthorizedException({ code: 'operator_authentication_required' });
    if (session.role !== GUARD_ADMIN_ROLE) {
      throw new ForbiddenException({ code: 'guard_admin_role_required' });
    }
    return session;
  }
}
