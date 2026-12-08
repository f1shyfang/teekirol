import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  NotFoundException,
  Param,
  Put,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import {
  PolicyDocumentError,
  PolicyVersionError,
  type CompanyPolicyConfigurator,
  type CompanyPolicyDocument,
  type EscalationDestination,
  type PolicyRepository,
} from '@teekirol/workflow-engine/dist/policy/index.js';

import type { OperatorSession, OperatorSessionResolver } from './ports.js';
import { OPERATOR_SESSION_RESOLVER, POLICY_CONFIGURATOR, POLICY_REPOSITORY } from './tokens.js';

/**
 * Company policy configuration routes.
 *
 * Operators configure enabled actions, thresholds, standing authorizations and
 * escalation destinations here. Publishing always creates a new version that starts
 * after the previous one; every response returns the stored document so the caller can
 * see the version that is now in effect.
 *
 * Company scope comes from the operator's session, and changing policy requires the
 * `policy_admin` role. A deployment that keeps configuration in another tool can omit
 * this controller from the module.
 */

interface IngressRequest {
  readonly headers: Record<string, string | string[] | undefined>;
  readonly method: string;
  readonly url: string;
}

const POLICY_ADMIN_ROLE = 'policy_admin';

@Controller('policies')
export class PolicyAdministrationController {
  constructor(
    @Inject(POLICY_REPOSITORY) private readonly policies: PolicyRepository,
    @Inject(POLICY_CONFIGURATOR) private readonly configurator: CompanyPolicyConfigurator,
    @Inject(OPERATOR_SESSION_RESOLVER) private readonly sessions: OperatorSessionResolver,
  ) {}

  @Get()
  async list(@Req() request: IngressRequest): Promise<{ policies: readonly CompanyPolicyDocument[] }> {
    const session = await this.requireSession(request);
    return { policies: await this.policies.listPolicies(session.actor.companyId) };
  }

  @Get(':policyId')
  async get(
    @Req() request: IngressRequest,
    @Param('policyId') policyId: string,
  ): Promise<{ policy: CompanyPolicyDocument }> {
    const session = await this.requireSession(request);
    const policy = await this.policies.getPolicy(session.actor.companyId, policyId);
    if (policy === null) throw new NotFoundException({ detail: `policy ${policyId} does not exist for this company` });
    return { policy };
  }

  /** Publish a complete new version of a policy. */
  @Put(':policyId/versions')
  async publishVersion(
    @Req() request: IngressRequest,
    @Param('policyId') policyId: string,
    @Body() body: Record<string, unknown>,
  ): Promise<{ policy: CompanyPolicyDocument }> {
    const session = await this.requirePolicyAdministrator(request);
    const version = body?.version;
    const effectiveFrom = body?.effectiveFrom;
    const rules = body?.rules;
    if (typeof version !== 'string' || typeof effectiveFrom !== 'string' || !Array.isArray(rules)) {
      throw new BadRequestException({ detail: 'version, effectiveFrom and rules are required' });
    }

    return {
      policy: await this.run(() =>
        this.configurator.publishVersion({
          companyId: session.actor.companyId,
          policyId,
          version,
          effectiveFrom,
          rules: rules as never,
          ...(Array.isArray(body?.escalations) ? { escalations: body.escalations as never } : {}),
          ...(typeof body?.effectiveUntil === 'string' ? { effectiveUntil: body.effectiveUntil } : {}),
          ...(typeof body?.notes === 'string' ? { notes: body.notes } : {}),
        }),
      ),
    };
  }

  /** Enable or disable one action for the company. */
  @Put(':policyId/actions/:action')
  async setActionEnabled(
    @Req() request: IngressRequest,
    @Param('policyId') policyId: string,
    @Param('action') action: string,
    @Body() body: Record<string, unknown>,
  ): Promise<{ policy: CompanyPolicyDocument }> {
    const session = await this.requirePolicyAdministrator(request);
    if (typeof body?.effectiveFrom !== 'string' || typeof body?.enabled !== 'boolean') {
      throw new BadRequestException({ detail: 'enabled and effectiveFrom are required' });
    }
    const toggle = {
      companyId: session.actor.companyId,
      policyId,
      action: action as never,
      effectiveFrom: body.effectiveFrom,
      ...(typeof body?.region === 'string' ? { region: body.region } : {}),
      ...(typeof body?.notes === 'string' ? { notes: body.notes } : {}),
    };

    return {
      policy: await this.run(() =>
        body.enabled === true ? this.configurator.enableAction(toggle) : this.configurator.disableAction(toggle),
      ),
    };
  }

  /** Add or replace an escalation destination in a new policy version. */
  @Put(':policyId/escalations')
  async setEscalationDestination(
    @Req() request: IngressRequest,
    @Param('policyId') policyId: string,
    @Body() body: Record<string, unknown>,
  ): Promise<{ policy: CompanyPolicyDocument }> {
    const session = await this.requirePolicyAdministrator(request);
    if (typeof body?.effectiveFrom !== 'string' || typeof body?.destination !== 'object' || body.destination === null) {
      throw new BadRequestException({ detail: 'destination and effectiveFrom are required' });
    }

    return {
      policy: await this.run(() =>
        this.configurator.setEscalationDestination({
          companyId: session.actor.companyId,
          policyId,
          destination: body.destination as EscalationDestination,
          effectiveFrom: body.effectiveFrom as string,
          ...(typeof body?.notes === 'string' ? { notes: body.notes } : {}),
        }),
      ),
    };
  }

  private async run(work: () => Promise<CompanyPolicyDocument>): Promise<CompanyPolicyDocument> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof PolicyDocumentError) {
        throw new BadRequestException({ detail: error.message, issues: error.issues });
      }
      if (error instanceof PolicyVersionError) {
        throw new BadRequestException({ detail: error.message });
      }
      throw error;
    }
  }

  private async requireSession(request: IngressRequest): Promise<OperatorSession> {
    const session = await this.sessions.resolve({
      headers: request.headers,
      method: request.method,
      path: request.url,
    });
    if (session === null) throw new UnauthorizedException({ detail: 'operator authentication is required' });
    return session;
  }

  private async requirePolicyAdministrator(request: IngressRequest): Promise<OperatorSession> {
    const session = await this.requireSession(request);
    if (session.role !== POLICY_ADMIN_ROLE) {
      throw new ForbiddenException({ detail: `${POLICY_ADMIN_ROLE} role is required to change company policy` });
    }
    return session;
  }
}
