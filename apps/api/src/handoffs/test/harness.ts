import { caseSnapshotSchema, type CaseSnapshot } from '@teekirol/shared-types';

import type { CoordinationOperatorPort } from '../domain/ports.js';
import { HandoffIntakeService } from '../handoff-intake.service.js';
import { OperatorCaseService } from '../operator-case.service.js';
import {
  FakeApprovals,
  FakeAudit,
  FakeHandoffRecords,
  FakeOperatorCaseStore,
  FakeOperationReview,
  FakeOwnership,
} from './fakes.js';
import { fixedRuntime } from './support.js';

export interface Harness {
  readonly store: FakeOperatorCaseStore;
  readonly ownership: FakeOwnership;
  readonly approvals: FakeApprovals;
  readonly operations: FakeOperationReview;
  readonly audit: FakeAudit;
  readonly handoffRecords: FakeHandoffRecords;
  readonly cases: OperatorCaseService;
  readonly intake: HandoffIntakeService;
}

export function createHarness(
  store: FakeOperatorCaseStore = new FakeOperatorCaseStore(),
  coordination?: CoordinationOperatorPort,
): Harness {
  const ownership = new FakeOwnership(store);
  const approvals = new FakeApprovals(store);
  const operations = new FakeOperationReview(store);
  const audit = new FakeAudit(store);
  const handoffRecords = new FakeHandoffRecords(store);
  const runtime = fixedRuntime();
  const cases = new OperatorCaseService(
    { caseStore: store, ownership, approvals, operations, audit, ...(coordination === undefined ? {} : { coordination }) },
    runtime,
  );
  const intake = new HandoffIntakeService({ caseStore: store, handoffRecords, audit }, runtime);
  return { store, ownership, approvals, operations, audit, handoffRecords, cases, intake };
}

/** Replace the operations on a snapshot, validated by the contract schema. */
export function withOperations(snapshot: CaseSnapshot, operations: CaseSnapshot['operations']): CaseSnapshot {
  return caseSnapshotSchema.parse({ ...snapshot, operations });
}

/** A copy of the snapshot whose single operation is ready to dispatch. */
export function withPendingOperation(snapshot: CaseSnapshot): CaseSnapshot {
  const operation = snapshot.operations[0];
  if (operation === undefined) throw new Error('snapshot has no operation to adapt');
  return withOperations(snapshot, [
    {
      ...operation,
      status: 'pending',
      statusDetail: 'awaiting_dispatch',
      attempts: [],
      requiresReconciliation: false,
    },
  ]);
}
