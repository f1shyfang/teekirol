import {
  CanActivate,
  Inject,
  Injectable,
  Module,
  UnauthorizedException,
  type DynamicModule,
  type ExecutionContext,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';

import { AnalyticsController } from '../analytics/http/analytics.controller.js';
import { AnalyticsOperatorService } from '../analytics/http/analytics-operator.service.js';
import { ANALYTICS_OPERATOR_PORT } from '../analytics/http/ports.js';
import { ApprovalsModule } from '../approvals/approvals.module.js';
import { HealthController } from '../health.js';
import { OPERATOR_AUTHENTICATOR } from '../handoffs/domain/ports.js';
import { OperatorHandoffsModule } from '../handoffs/handoffs.module.js';
import { bearerToken } from '../handoffs/http/operator-session.js';
import { OperationsController } from '../operations/operations.controller.js';
import { OPERATIONS_SERVICE } from '../operations/operations.service.js';
import { WebChatModule } from '../channels/web-chat/module.js';
import { GuardrailsModule } from '../guardrails/module.js';
import { COORDINATION_CALLBACK_HANDLER } from '../coordination/ports.js';
import { MerchantCallbackController } from '../coordination/merchant-callback.controller.js';
import { CONVERSATION_FOUNDATION } from '../conversations/foundation.js';
import { ConversationsWireController } from '../conversations/http/controller.js';
import {
  CONVERSATION_WIRE_POLICY,
  type ConversationWirePolicy,
} from '../conversations/http/wire-policy.js';
import type { ConciergeComposition } from './composition.js';

/**
 * The NestJS composition root for the concierge pilot.
 *
 * Everything reachable over HTTP is registered here, and nothing registers itself at
 * import time:
 *
 * | Route | Owner | Guard |
 * | --- | --- | --- |
 * | `GET /health` | starter, preserved | none |
 * | `/channels/web-chat/*` | H-chat | session header, resolved server-side |
 * | `/channels/web-chat/coordination/*` | team inquiry | session header plus scoped verification |
 * | `/coordination/merchant-callback` | fixture merchant | provider and merchant proofs over raw bytes |
 * | `/operator/cases/*` | I | operator bearer session, company-scoped |
 * | `/analytics/*` | Coach | operator bearer session, company-scoped, plus an explicit grant |
 * | `/approvals/*`, `/policies/*` | D | operator bearer session |
 * | `/operations/*` | E | operator bearer session (this module) |
 * | `/guard-settings/*` | platform guard | `policy_admin` operator session |
 * | `/v1/conversations/*` | Conversations API | bearer credential plus route scope, only on the enabled fixture |
 * | `/v1/*` (AI service) | F | service token when configured, loopback otherwise |
 *
 * The AI service is a separate process: this module never exposes its turn endpoint.
 *
 * `/v1/conversations` is mounted only when the caller passes the explicit programmatic mount below:
 * the enabled local fixture's root passes it after its own readiness checks, and every other boot —
 * baseline, ordinary pilot — registers no controller and no dependency token for it. No environment
 * variable of this module turns it on, and there is no injected fallback: a mount without its
 * composed policy or without the composed foundation is refused here rather than answered empty.
 */

export const CONCIERGE_OPERATIONS_ACTOR = 'teekirol.concierge.operationsActor';

interface GuardedRequest {
  headers?: { readonly authorization?: string | string[] };
  originalUrl?: string;
  url?: string;
  route?: { path?: string };
  actor?: unknown;
}

/**
 * Authenticates the operator routes E owns.
 *
 * The merged operations controller reads `request.actor` and documents that J supplies the
 * guard. A global guard is used so the controller is not edited: it acts only on
 * `/operations` paths and allows every other route through untouched. Without a valid
 * bearer token it answers 401 rather than defaulting to any actor.
 */
@Injectable()
export class OperationsActorGuard implements CanActivate {
  constructor(
    @Inject(CONCIERGE_OPERATIONS_ACTOR)
    private readonly resolve: (token: string | null) => unknown,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<GuardedRequest>();
    const path = request.route?.path ?? request.originalUrl ?? request.url ?? '';
    if (!path.startsWith('/operations')) return true;

    const token = bearerToken(request.headers?.authorization);
    const actor = this.resolve(token);
    if (actor === null || actor === undefined) {
      throw new UnauthorizedException({
        error: { code: 'unauthenticated', message: 'Sign in to the operator console.' },
      });
    }
    request.actor = actor;
    return true;
  }
}

/**
 * Runs the expiry and recovery sweeps: once at startup, then on an interval.
 *
 * A restart is exactly when these matter — a claim left behind by the crashed process and a
 * verification that expired while the process was down both have to be resolved before the
 * next customer turn. The interval is unref'd so it never keeps the process alive on its
 * own.
 */
@Injectable()
export class ConciergeMaintenance implements OnApplicationShutdown {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly run: () => Promise<void>,
    private readonly intervalMs: number,
  ) {}

  start(): void {
    if (this.intervalMs <= 0) return;
    void this.run();
    this.timer = setInterval(() => void this.run(), this.intervalMs);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }
}

/**
 * The one explicit programmatic mount of the Conversations HTTP surface.
 *
 * It carries the composed wire policy and nothing else: the controller injects it, so a mount that
 * failed to bind it fails at boot instead of answering with an empty decision. The policy is built by
 * the caller that performed the readiness checks, over the composition's own foundation, store and
 * content gate — this module never constructs one and never infers one from the environment.
 */
export interface ConversationsHttpMount {
  readonly policy: ConversationWirePolicy;
}

export interface ConciergeModuleOptions {
  /** Absent (or null): no v1 route, no pre-parser adapter, exactly the surfaces of before. */
  readonly conversationsHttp?: ConversationsHttpMount | null;
}

@Module({})
export class ConciergeModule {
  static register(
    composition: ConciergeComposition,
    options: ConciergeModuleOptions = {},
  ): DynamicModule {
    // Analytics is registered only when the fixture option produced a concrete port: an off
    // deployment has no analytics route at all, rather than one that answers empty.
    const analytics = composition.analytics;
    const operatorPorts =
      analytics === null
        ? composition.operator.ports
        : { ...composition.operator.ports, authenticator: analytics.authenticator };

    const conversationsHttp = options.conversationsHttp ?? null;
    if (conversationsHttp !== null && composition.conversations === null) {
      // A mount with no foundation behind it would answer every request with a bounded 503, which is
      // not a surface: it is refused here, before Nest is created.
      throw new TypeError(
        'the Conversations HTTP mount needs the composed foundation: no controller is registered without it',
      );
    }

    const maintenance = new ConciergeMaintenance(async () => {
      try {
        const report = await composition.runMaintenance();
        for (const error of report.errors) console.error(`concierge maintenance: ${error}`);
      } catch (error) {
        console.error(
          `concierge maintenance failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }, composition.config.recoveryIntervalMs);
    maintenance.start();

    return {
      module: ConciergeModule,
      imports: [
        WebChatModule.forRoot({
          sessions: composition.sessions,
          deliveries: null,
          transport: composition.chat.transport,
          replies: composition.chat.replies,
          clock: composition.clock,
          companyId: composition.config.companyId,
          gateway: composition.gateway,
          guard: composition.contentGate,
          // The transport boundary uses the same decision service and key, so a reply can
          // only be sent under a current exact recipient and content claim.
          claimGuard: composition.channelGuard,
          ...(composition.coordination === null
            ? {}
            : {
                coordination: {
                  panel: composition.coordination.panel,
                  service: composition.coordination.service,
                  customer: composition.coordination.customer,
                },
              }),
        }),
        ApprovalsModule.forRoot({
          policies: composition.policyRepository,
          approvals: composition.operator.approvalsModule.approvals,
          cases: composition.operator.approvalsModule.cases,
          audit: composition.operator.approvalsModule.audit,
          operatorSessions: composition.operator.sessions,
        }),
        // The operator authenticator is the analytics-extended one when the Coach surfaces are
        // registered, so a configured local actor session resolves for the console and for these
        // handoff routes through one guard.
        OperatorHandoffsModule.register(operatorPorts),
        // Settings publication and the decision read. Both take the company from the
        // authenticated operator session, never from the request.
        GuardrailsModule.forRoot({
          settings: composition.guardrails.settings,
          reads: composition.guardrails.reads,
          dispatches: composition.guardrails.dispatches,
          sessions: composition.operator.sessions,
        }),
      ],
      controllers: [
        ...(composition.coordination?.callback === null || composition.coordination === null
          ? [HealthController, OperationsController]
          : [HealthController, OperationsController, MerchantCallbackController]),
        ...(analytics === null ? [] : [AnalyticsController]),
        ...(conversationsHttp === null ? [] : [ConversationsWireController]),
      ],
      providers: [
        { provide: OPERATIONS_SERVICE, useValue: composition.operator.operations },
        // Data, not a route: registered so a local acceptance run resolves the real services from
        // the ordinary module, and absent when the fixture option was not passed.
        ...(composition.conversations === null
          ? []
          : [{ provide: CONVERSATION_FOUNDATION, useValue: composition.conversations }]),
        // The one token the mounted controller injects: the policy the caller composed over this
        // composition's own foundation, store and content gate.
        ...(conversationsHttp === null
          ? []
          : [{ provide: CONVERSATION_WIRE_POLICY, useValue: conversationsHttp.policy }]),
        {
          provide: CONCIERGE_OPERATIONS_ACTOR,
          useValue: (token: string | null) => composition.operator.operationsActorFor(token),
        },
        ...(composition.coordination?.callback === null || composition.coordination === null
          ? []
          : [{ provide: COORDINATION_CALLBACK_HANDLER, useValue: composition.coordination.callback }]),
        ...(analytics === null
          ? []
          : [
              // The controller's guard resolves the session from this module, and the
              // use-case layer asks this port for the actor's explicit grants.
              { provide: OPERATOR_AUTHENTICATOR, useValue: analytics.authenticator },
              { provide: ANALYTICS_OPERATOR_PORT, useValue: analytics.port },
              AnalyticsOperatorService,
            ]),
        { provide: APP_GUARD, useClass: OperationsActorGuard },
        { provide: ConciergeMaintenance, useValue: maintenance },
        { provide: 'TEEKIROL_CONCIERGE_SHUTDOWN', useValue: () => composition.stop() },
      ],
    };
  }
}
