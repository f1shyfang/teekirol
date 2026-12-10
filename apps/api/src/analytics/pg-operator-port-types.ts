/**
 * The commands and reports the PostgreSQL operator port exposes beyond the HTTP port.
 *
 * They live in their own module so the read module, the command module and the public port can
 * share one definition without importing each other in a cycle. Both are operator commands: the
 * draft store is an explicit authorized write, and the maintenance request only queues work.
 */
import type { AnalyticsWindow } from '@teekirol/shared-types';

/** One stored definition draft, which a publication later makes current. */
export interface DefinitionDraftCommand {
  readonly companyId: string;
  readonly actorId: string;
  readonly requestKey: string;
  readonly kind: 'rubric' | 'taxonomy';
  /** The draft as the tenant owns it, in the definition contract, with `status: 'draft'`. */
  readonly definition: unknown;
}

/**
 * A maintenance request to deduplicate reviewed drafts of one flagged window.
 *
 * It names the pattern, the window, the evidence revision the drafts must have been reviewed
 * against and the baseline and metric the reviewer expected. The same key with the same content is
 * one job; the same key with different content is a conflict.
 */
export interface CoachingMaintenanceCommand {
  readonly companyId: string;
  readonly actorId: string;
  readonly requestKey: string;
  readonly patternId: string;
  readonly patternVersion: string;
  readonly window: AnalyticsWindow;
  readonly evidenceGeneration: number;
  readonly baseline: string;
  readonly metric: string;
  readonly reason: string;
}

export interface CoachingMaintenanceReport {
  readonly companyId: string;
  readonly patternId: string;
  readonly patternVersion: string;
  readonly window: AnalyticsWindow;
  readonly evidenceGeneration: number;
  /** The durable job that will draft when this call created it, else null. */
  readonly queuedJobId: string | null;
  /** True when an identical request had already queued the same job. */
  readonly replayed: boolean;
  /** Undecided duplicates this pass superseded; the oldest draft stays current. */
  readonly supersededProposalIds: readonly string[];
  /** Decided drafts with identical content, left untouched so their history stays inspectable. */
  readonly retainedProposalIds: readonly string[];
  /** What the pass concluded, in one sentence a maintenance log can print. */
  readonly note: string;
}
