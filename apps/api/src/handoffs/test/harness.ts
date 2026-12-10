import { caseSnapshotSchema, type CaseSnapshot } from '@teekirol/shared-types';

import type { CoordinationOperatorPort, OperatorTextGuard } from '../domain/ports.js';
import { HandoffIntakeService } from '../handoff-intake.service.js';
import { OperatorCaseService } from '../operator-case.service.js';
import {
  FakeApprovals,
  FakeAudit,
  FakeHandoffRecords,
  FakeOperatorCaseStore,
  FakeOperationReview,
  FakeOwnership,
  FakeTextGuard,
} from './fakes.js';
import { fixedRuntime } from './support.js';

export interface Harness {
  readonly store: FakeOperatorCaseStore;
  readonly ownership: FakeOwnership;
  readonly approvals: FakeApprovals;
  readonly operations: FakeOperationReview;
  readonly audit: FakeAudit;
  readonly handoffRecords: FakeHandoffRecords;
  readonly textGuard: OperatorTextGuard;
  readonly cases: OperatorCaseService;
  readonly intake: HandoffIntakeService;
}

export interface HarnessOptions {
  /** Replaces the permissive default guard, for a test that wants a refusal. */
  readonly textGuard?: OperatorTextGuard;
  /** The outreach inquiry, when a test exercises the coordination section. */
  readonly coordination?: CoordinationOperatorPort;
}

/**
 * Read the second argument.
 *
 * A test that only wants an inquiry may pass the port itself, which is how the coordination
 * suite names the fake it inspects; a test that swaps the guard passes the options object.
 */
function harnessOptions(options: HarnessOptions | CoordinationOperatorPort): HarnessOptions {
  return 'releaseBlocker' in options ? { coordination: options } : options;
}

export function createHarness(
  store: FakeOperatorCaseStore = new FakeOperatorCaseStore(),
  options: HarnessOptions | CoordinationOperatorPort = {},
): Harness {
  const ownership = new FakeOwnership(store);
  const approvals = new FakeApprovals(store);
  const operations = new FakeOperationReview(store);
  const audit = new FakeAudit(store);
  const handoffRecords = new FakeHandoffRecords(store);
  const runtime = fixedRuntime();
  const resolved = harnessOptions(options);
  const textGuard = resolved.textGuard ?? new FakeTextGuard();
  const coordination = resolved.coordination;
  const cases = new OperatorCaseService(
    {
      caseStore: store,
      ownership,
      approvals,
      operations,
      audit,
      textGuard,
      ...(coordination === undefined ? {} : { coordination }),
    },
    runtime,
  );
  const intake = new HandoffIntakeService({ caseStore: store, handoffRecords, audit }, runtime);
  return { store, ownership, approvals, operations, audit, handoffRecords, textGuard, cases, intake };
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
