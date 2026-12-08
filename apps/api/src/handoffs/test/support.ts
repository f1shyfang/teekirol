import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  caseSnapshotSchema,
  type AuthenticatedActor,
  type CaseSnapshot,
  type Handoff,
  type Operation,
} from '@teekirol/shared-types';

import { operatorPrincipal, type OperatorPrincipal } from '../domain/operator.js';
import type { OperatorRuntime } from '../domain/ports.js';

/** Inside the verification window of every booking fixture (expires 03:15Z). */
export const FIXED_NOW = '2026-03-04T02:25:00.000Z';

/**
 * A deterministic clock and id source.
 *
 * Ids keep the UUID version and variant nibbles the contract schemas require, so a test
 * cannot pass with an identifier production would reject.
 */
export function fixedRuntime(now = FIXED_NOW): OperatorRuntime {
  let counter = 0;
  return {
    now: () => now,
    newId: () => {
      counter += 1;
      return `99999999-0000-4000-8000-${String(counter).padStart(12, '0')}`;
    },
  };
}

/** Absolute path to the authoritative fixture directory published by assignment A. */
export function fixtureDirectory(): string {
  const packageJson = require.resolve('@teekirol/shared-types/package.json');
  return join(dirname(packageJson), 'fixtures', 'v1');
}

export function loadFixtureDocument(relativePath: string): unknown {
  const path = join(fixtureDirectory(), relativePath);
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

export function loadFixtureSnapshot(
  name:
    | 'case-snapshot.booking-confirmed'
    | 'case-snapshot.unknown-outcome-handoff'
    | 'case-snapshot.refund-awaiting-approval',
): CaseSnapshot {
  return caseSnapshotSchema.parse(loadFixtureDocument(`valid/${name}.json`));
}

export function without<T extends object>(value: T, keys: readonly string[]): T {
  const copy = { ...value } as Record<string, unknown>;
  for (const key of keys) delete copy[key];
  return copy as T;
}

/** A booking case whose confirmation is captured but whose write has not been sent. */
export function automationOwnedBookingCase(): CaseSnapshot {
  const base = loadFixtureSnapshot('case-snapshot.booking-confirmed');
  const pendingOperation = operationWithout(base.operations[0], [
    'externalReference',
    'lastReconciledAt',
  ]);
  return caseSnapshotSchema.parse({
    ...base,
    snapshotAt: '2026-03-04T02:19:00.000Z',
    case: {
      ...base.case,
      status: 'awaiting_operator',
      owner: { kind: 'automation', claimVersion: 1, automationPaused: false },
      lastConfirmedStep: {
        stepId: 'booking-change-1',
        step: 'parameters_confirmed',
        recordedAt: '2026-03-04T02:17:00.000Z',
        operationId: 'ffffffff-0000-4000-8000-000000000001',
      },
      updatedAt: '2026-03-04T02:19:00.000Z',
    },
    operations: [
      {
        ...pendingOperation,
        status: 'pending',
        statusDetail: 'awaiting_dispatch',
        attempts: [],
        requiresReconciliation: false,
      },
    ],
    handoff: undefined,
  });
}

/** The same booking case with an operation currently in front of the backend. */
export function bookingCaseWithDispatchInFlight(): CaseSnapshot {
  const base = automationOwnedBookingCase();
  const operation = base.operations[0];
  return caseSnapshotSchema.parse({
    ...base,
    case: {
      ...base.case,
      lastConfirmedStep: {
        stepId: 'booking-change-1',
        step: 'dispatched',
        recordedAt: '2026-03-04T02:19:00.000Z',
        operationId: operation.operationId,
      },
    },
    operations: [
      {
        ...operation,
        status: 'in_flight',
        statusDetail: 'dispatched',
      },
    ],
  });
}

/** The same booking case, confirmed and settled. */
export function resolvedBookingCase(): CaseSnapshot {
  return loadFixtureSnapshot('case-snapshot.booking-confirmed');
}

/** A case an operator already owns with an operation whose outcome is unknown. */
export function uncertainHandoffSnapshot(): CaseSnapshot {
  return loadFixtureSnapshot('case-snapshot.unknown-outcome-handoff');
}

export function refundAwaitingApprovalSnapshot(): CaseSnapshot {
  return loadFixtureSnapshot('case-snapshot.refund-awaiting-approval');
}

export function operationWithout(operation: Operation, keys: readonly string[]): Operation {
  return without(operation, keys);
}

export function actorOfKind(snapshot: CaseSnapshot, kind: AuthenticatedActor['kind'], index = 0): AuthenticatedActor {
  const actors = snapshot.actors.filter((actor) => actor.kind === kind);
  const actor = actors[index];
  if (actor === undefined) throw new Error(`fixture has no ${kind} actor at index ${index}`);
  return actor;
}

/** The SSO operator in the refund fixture, who may approve. */
export function approvingOperator(): AuthenticatedActor {
  return actorOfKind(refundAwaitingApprovalSnapshot(), 'operator');
}

export function principalFor(actor: AuthenticatedActor, companyId = actor.companyId): OperatorPrincipal {
  return operatorPrincipal(actor, companyId);
}

/** An operator with read and write authority on the case but no approval permission. */
export function operatorWithoutApproval(companyId: string, caseId: string): AuthenticatedActor {
  const base = approvingOperator();
  return {
    ...base,
    actorId: 'aaaaaaaa-0000-4000-8000-000000000004',
    companyId,
    authorities: [{ resourceType: 'case', resourceId: caseId, permissions: ['read', 'write'] }],
  };
}

/** An operator at a different company, holding authority over a case id by mistake. */
export function operatorAtOtherCompany(companyId: string, caseId: string): AuthenticatedActor {
  const base = approvingOperator();
  return {
    ...base,
    actorId: 'aaaaaaaa-0000-4000-8000-000000000005',
    companyId,
    authorities: [{ resourceType: 'case', resourceId: caseId, permissions: ['read', 'write', 'approve'] }],
  };
}

/** An operator with no authority over the given case. */
export function operatorWithoutCaseAuthority(): AuthenticatedActor {
  const base = approvingOperator();
  return {
    ...base,
    actorId: 'aaaaaaaa-0000-4000-8000-000000000006',
    authorities: [
      {
        resourceType: 'case',
        resourceId: '00000000-0000-4000-8000-000000000000',
        permissions: ['read', 'write', 'approve'],
      },
    ],
  };
}

export function customerPrincipal(snapshot: CaseSnapshot): OperatorPrincipal {
  const actor = actorOfKind(snapshot, 'customer');
  return operatorPrincipal(actor, actor.companyId);
}

export function requestedHandoff(overrides: Partial<Handoff> = {}): Handoff {
  const base = loadFixtureDocument('valid/handoff.operator-accepted.json') as Handoff;
  return { ...base, status: 'requested', automationPaused: false, ...overrides };
}
