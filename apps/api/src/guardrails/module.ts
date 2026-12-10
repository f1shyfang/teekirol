import { Module, type DynamicModule } from '@nestjs/common';

import type { OperatorSessionResolver } from '../approvals/ports.js';
import { OPERATOR_SESSION_RESOLVER } from '../approvals/tokens.js';
import { GuardDecisionController } from './decisions.controller.js';
import { GuardDispatchController } from './dispatches.controller.js';
import { GuardDispatchReviewService } from './dispatch-review.service.js';
import { GuardDecisionReadService } from './read.service.js';
import { GuardSettingsController } from './settings.controller.js';
import { GuardSettingsService } from './settings.service.js';
import {
  GUARD_DECISION_READ_SERVICE,
  GUARD_DISPATCH_REVIEW_SERVICE,
  GUARD_SETTINGS_SERVICE,
} from './tokens.js';

/**
 * Guard settings administration, decision read and parked-dispatch review routes.
 *
 * Registered explicitly by the composition root with the company-scoped operator session
 * resolver and the services behind them. Without `forRoot` there are no routes, so a
 * half-configured deployment cannot expose a guard endpoint.
 */

export interface GuardrailsModuleOptions {
  readonly settings: GuardSettingsService;
  readonly reads: GuardDecisionReadService;
  readonly dispatches: GuardDispatchReviewService;
  readonly sessions: OperatorSessionResolver;
}

@Module({})
export class GuardrailsModule {
  static forRoot(options: GuardrailsModuleOptions): DynamicModule {
    return {
      module: GuardrailsModule,
      controllers: [GuardSettingsController, GuardDecisionController, GuardDispatchController],
      providers: [
        { provide: GUARD_SETTINGS_SERVICE, useValue: options.settings },
        { provide: GUARD_DECISION_READ_SERVICE, useValue: options.reads },
        { provide: GUARD_DISPATCH_REVIEW_SERVICE, useValue: options.dispatches },
        { provide: OPERATOR_SESSION_RESOLVER, useValue: options.sessions },
      ],
    };
  }
}
