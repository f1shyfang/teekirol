import { Module, type DynamicModule } from '@nestjs/common';
import {
  CompanyPolicyConfigurator,
  type MutablePolicyRepository,
} from '@teekirol/workflow-engine/dist/policy/index.js';

import { ApprovalService } from './approval.service.js';
import { ApprovalsController } from './approvals.controller.js';
import type { ApprovalAuditPort, ApprovalCaseStore, ApprovalStore, OperatorSessionResolver } from './ports.js';
import { UnresolvedOperatorSession } from './ports.js';
import { PolicyAdministrationController } from './policy-admin.controller.js';
import { OPERATOR_SESSION_RESOLVER, POLICY_CONFIGURATOR, POLICY_REPOSITORY } from './tokens.js';

/**
 * Approvals module for the API composition root.
 *
 * The module is registered with `ApprovalsModule.forRoot(...)` by the integration
 * owner, which supplies the company-scoped operator session resolver and the storage
 * adapters. Nothing registers itself at import time: without `forRoot` there are no
 * providers and no routes, so a half-configured deployment cannot expose an unguarded
 * approval endpoint.
 *
 * `omitPolicyAdministration` leaves the policy configuration routes out when company
 * policy is managed in another tool.
 */

export interface ApprovalsModuleOptions {
  readonly policies: MutablePolicyRepository;
  readonly approvals: ApprovalStore;
  readonly cases: ApprovalCaseStore;
  readonly audit: ApprovalAuditPort;
  /** Company-scoped operator authentication. Defaults to a resolver that never authenticates. */
  readonly operatorSessions?: OperatorSessionResolver;
  readonly validityMinutes?: number;
  readonly omitPolicyAdministration?: boolean;
}

@Module({})
export class ApprovalsModule {
  static forRoot(options: ApprovalsModuleOptions): DynamicModule {
    const controllers =
      options.omitPolicyAdministration === true
        ? [ApprovalsController]
        : [ApprovalsController, PolicyAdministrationController];

    return {
      module: ApprovalsModule,
      controllers,
      providers: [
        {
          provide: OPERATOR_SESSION_RESOLVER,
          useValue: options.operatorSessions ?? new UnresolvedOperatorSession(),
        },
        { provide: POLICY_REPOSITORY, useValue: options.policies },
        { provide: POLICY_CONFIGURATOR, useValue: new CompanyPolicyConfigurator(options.policies) },
        {
          provide: ApprovalService,
          useFactory: () =>
            new ApprovalService({
              policies: options.policies,
              approvals: options.approvals,
              cases: options.cases,
              audit: options.audit,
              ...(options.validityMinutes === undefined ? {} : { validityMinutes: options.validityMinutes }),
            }),
        },
      ],
      exports: [ApprovalService, POLICY_CONFIGURATOR, POLICY_REPOSITORY],
    };
  }
}
