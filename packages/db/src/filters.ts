import type { CaseStatus, Workflow } from '@teekirol/shared-types';

/** Filters for the operator case queue and reporting queries. */
export interface CaseListFilter {
  readonly status?: CaseStatus;
  readonly workflow?: Workflow;
  readonly ownerKind?: 'automation' | 'operator';
  readonly limit?: number;
}
