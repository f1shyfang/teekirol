import { Module, type DynamicModule } from '@nestjs/common';

import type {
  CoordinationOperatorPort,
  HandoffRecordPort,
  OperatorApprovalPort,
  OperatorAuditPort,
  OperatorAuthenticator,
  OperatorCaseStore,
  OperatorOwnershipPort,
  OperatorRuntime,
  OperatorTextGuard,
  OperationReviewPort,
} from './domain/ports.js';
import {
  OPERATION_REVIEW,
  OPERATOR_APPROVALS,
  OPERATOR_COORDINATION,
  OPERATOR_AUDIT,
  OPERATOR_AUTHENTICATOR,
  OPERATOR_CASE_STORE,
  OPERATOR_HANDOFF_RECORDS,
  OPERATOR_OWNERSHIP,
  OPERATOR_RUNTIME,
  OPERATOR_TEXT_GUARD,
} from './domain/ports.js';
import { systemRuntime } from './domain/runtime.js';
import { HandoffIntakeService } from './handoff-intake.service.js';
import { OperatorCasesController } from './http/operator.controller.js';
import { OperatorSessionGuard } from './http/operator-session.js';
import { OperatorCaseService } from './operator-case.service.js';

/** The ports the operator console needs. J binds one implementation per port. */
export interface OperatorHandoffsPorts {
  readonly authenticator: OperatorAuthenticator;
  readonly caseStore: OperatorCaseStore;
  readonly ownership: OperatorOwnershipPort;
  readonly handoffRecords: HandoffRecordPort;
  readonly approvals: OperatorApprovalPort;
  readonly operationReview: OperationReviewPort;
  readonly audit: OperatorAuditPort;
  /**
   * The guard for operator free text. It is required: a module composed without it would
   * keep notes and project text that no current revision admitted.
   */
  readonly textGuard: OperatorTextGuard;
  /** Optional clock and id source; the system clock is used when omitted. */
  readonly runtime?: OperatorRuntime;
  /** The outreach inquiry, when this deployment has one. */
  readonly coordination?: CoordinationOperatorPort;
}

/**
 * Operator handoff module.
 *
 * `register` takes the port implementations explicitly, so the module cannot start
 * without a company-scoped authenticator and a company-scoped case store. J wires it in
 * the API composition root after B, D and E publish their implementations.
 */
@Module({})
export class OperatorHandoffsModule {
  static register(ports: OperatorHandoffsPorts): DynamicModule {
    return {
      module: OperatorHandoffsModule,
      controllers: [OperatorCasesController],
      providers: [
        { provide: OPERATOR_AUTHENTICATOR, useValue: ports.authenticator },
        { provide: OPERATOR_CASE_STORE, useValue: ports.caseStore },
        { provide: OPERATOR_OWNERSHIP, useValue: ports.ownership },
        { provide: OPERATOR_HANDOFF_RECORDS, useValue: ports.handoffRecords },
        { provide: OPERATOR_APPROVALS, useValue: ports.approvals },
        { provide: OPERATION_REVIEW, useValue: ports.operationReview },
        { provide: OPERATOR_AUDIT, useValue: ports.audit },
        { provide: OPERATOR_RUNTIME, useValue: ports.runtime ?? systemRuntime },
        { provide: OPERATOR_TEXT_GUARD, useValue: ports.textGuard },
        ...(ports.coordination === undefined
          ? []
          : [{ provide: OPERATOR_COORDINATION, useValue: ports.coordination }]),
        {
          provide: OperatorCaseService,
          useFactory: (
            caseStore: OperatorCaseStore,
            ownership: OperatorOwnershipPort,
            approvals: OperatorApprovalPort,
            operations: OperationReviewPort,
            audit: OperatorAuditPort,
            textGuard: OperatorTextGuard,
            runtime: OperatorRuntime,
            coordination?: CoordinationOperatorPort,
          ) =>
            new OperatorCaseService(
              {
                caseStore,
                ownership,
                approvals,
                operations,
                audit,
                textGuard,
                ...(coordination === undefined ? {} : { coordination }),
              },
              runtime,
            ),
          inject: [
            OPERATOR_CASE_STORE,
            OPERATOR_OWNERSHIP,
            OPERATOR_APPROVALS,
            OPERATION_REVIEW,
            OPERATOR_AUDIT,
            OPERATOR_TEXT_GUARD,
            OPERATOR_RUNTIME,
            { token: OPERATOR_COORDINATION, optional: true },
          ],
        },
        {
          provide: HandoffIntakeService,
          useFactory: (
            caseStore: OperatorCaseStore,
            handoffRecords: HandoffRecordPort,
            audit: OperatorAuditPort,
            runtime: OperatorRuntime,
          ) => new HandoffIntakeService({ caseStore, handoffRecords, audit }, runtime),
          inject: [OPERATOR_CASE_STORE, OPERATOR_HANDOFF_RECORDS, OPERATOR_AUDIT, OPERATOR_RUNTIME],
        },
        OperatorSessionGuard,
      ],
    };
  }
}
