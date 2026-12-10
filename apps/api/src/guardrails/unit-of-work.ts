import type { ConciergeStore } from '@teekirol/db';
import type { GuardUnitOfWork } from '@teekirol/guardrails';

/**
 * Adapt the company-scoped PostgreSQL store to the guard's unit of work.
 *
 * The store already opens one transaction per company and binds every repository to it.
 * The guard scope is a member of that scope, so a decision, a sanitized checkpoint and the
 * write they authorize share the same transaction.
 */
export function createGuardUnitOfWork(store: ConciergeStore): GuardUnitOfWork {
  return {
    transaction: (companyId, work) =>
      store.transaction(companyId, (scope) => work(scope.guard)),
  };
}
