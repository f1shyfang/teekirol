import type { ConciergeStore, PolicyVersionView } from '@teekirol/db';
import type { ActionKind, PolicyDecision } from '@teekirol/shared-types';
import { z } from 'zod';
import {
  assertValidPolicyDocument,
  PolicyRegistry,
  PolicyVersionError,
  type CompanyPolicyDocument,
  type MutablePolicyRepository,
  type PolicyVersion,
} from '@teekirol/workflow-engine';

import type { ConciergeConfig } from './config.js';

/**
 * Company policy, stored in PostgreSQL and evaluated by the merged policy engine.
 *
 * `PolicyVersionRecord` keeps one immutable row per published version; a document is the
 * set of its versions. This adapter maps between the two shapes and does not interpret a
 * rule: `evaluatePolicyDecision` in `@teekirol/workflow-engine` decides.
 *
 * `savePolicy` only inserts versions that are not stored yet. The configurator appends a
 * version to the document it read, so re-recording an existing version would either fail
 * on the primary key or rewrite history.
 */

interface DocumentFromRows {
  readonly document: CompanyPolicyDocument;
}

/**
 * The stored form of one policy version: the version document itself. The rule and
 * escalation entries are validated deeply by `assertValidPolicyDocument`, which owns the
 * configuration format; this shape only proves the row holds a version document.
 */
const storedVersionShape = z
  .object({
    version: z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+$/),
    effectiveFrom: z.string().min(1),
    effectiveUntil: z.string().min(1).optional(),
    rules: z.array(z.record(z.unknown())).min(1),
    escalations: z.array(z.record(z.unknown())).default([]),
    notes: z.string().max(500).optional(),
  })
  .strict();

function versionFromRow(row: PolicyVersionView): PolicyVersion {
  const parsed = storedVersionShape.safeParse(row.config);
  if (!parsed.success) {
    throw new PolicyVersionError(
      `stored version ${row.policyId} ${row.version} is not a policy version document`,
    );
  }
  const version = parsed.data as unknown as PolicyVersion;
  return {
    ...version,
    version: row.version,
    effectiveFrom: row.effectiveFrom,
    ...(row.effectiveTo === null ? {} : { effectiveUntil: row.effectiveTo }),
  };
}

function documentFromRows(companyId: string, rows: readonly PolicyVersionView[]): DocumentFromRows | null {
  if (rows.length === 0) return null;
  const policyId = rows[0].policyId;
  const versions = rows
    .filter((row) => row.policyId === policyId && row.enabled)
    .map(versionFromRow)
    .sort((left, right) => left.effectiveFrom.localeCompare(right.effectiveFrom));

  const actions = new Set<ActionKind>();
  for (const row of rows) {
    if (row.action !== null) actions.add(row.action);
  }
  for (const version of versions) {
    for (const rule of version.rules) actions.add(rule.action);
  }

  const document: CompanyPolicyDocument = {
    format: 1,
    companyId,
    policyId,
    scope: { actions: [...actions].sort() },
    versions,
  };
  return { document: assertValidPolicyDocument(document) };
}

export function createPolicyRepository(store: ConciergeStore): MutablePolicyRepository {
  async function rowsFor(companyId: string, policyId?: string): Promise<PolicyVersionView[]> {
    const rows = await store.transaction(companyId, (scope) => scope.policies.listForCompany(companyId));
    return policyId === undefined ? rows : rows.filter((row) => row.policyId === policyId);
  }

  return {
    async listPolicies(companyId) {
      const rows = await rowsFor(companyId);
      const policyIds = [...new Set(rows.map((row) => row.policyId))].sort();
      const documents: CompanyPolicyDocument[] = [];
      for (const policyId of policyIds) {
        const document = documentFromRows(companyId, rows.filter((row) => row.policyId === policyId));
        if (document !== null) documents.push(document.document);
      }
      return documents;
    },

    async getPolicy(companyId, policyId) {
      const rows = await rowsFor(companyId, policyId);
      const document = documentFromRows(companyId, rows);
      return document === null ? null : document.document;
    },

    async savePolicy(input) {
      const document = assertValidPolicyDocument(input);
      const existing = new Set(
        (await rowsFor(document.companyId, document.policyId)).map((row) => row.version),
      );
      const action = document.scope.actions.length === 1 ? document.scope.actions[0] : undefined;

      for (const version of document.versions) {
        if (existing.has(version.version)) continue;
        await store.transaction(document.companyId, (scope) =>
          scope.policies.recordVersion({
            companyId: document.companyId,
            policyId: document.policyId,
            version: version.version,
            ...(action === undefined ? {} : { action }),
            enabled: true,
            effectiveFrom: version.effectiveFrom,
            ...(version.effectiveUntil === undefined ? {} : { effectiveTo: version.effectiveUntil }),
            config: version,
          }),
        );
      }

      return document;
    },
  };
}

/**
 * Seed the pilot policy once.
 *
 * Version 1.0.0 enables booking changes, requires an approval above the configured
 * threshold and refuses a change fee above the configured limit. The version identifier and
 * effective date are configuration, so a decision cites exactly what was published. Seeding
 * is idempotent: an existing document is never overwritten, and an operator publishing a
 * later version through the policy-admin routes supersedes this one.
 *
 * The document is written complete because a policy document with no versions has nowhere
 * to live in `PolicyVersionRecord` (B's table stores versions, not empty documents). A later
 * version, including one created through the admin routes, reads this document and appends
 * to it.
 */
export async function ensurePilotPolicy(
  repository: MutablePolicyRepository,
  config: ConciergeConfig,
): Promise<void> {
  const existing = await repository.getPolicy(config.companyId, config.policy.policyId);
  if (existing !== null) return;

  const document: CompanyPolicyDocument = {
    format: 1,
    companyId: config.companyId,
    policyId: config.policy.policyId,
    scope: { actions: ['booking.update'] },
    versions: [
      {
        version: config.policy.version,
        effectiveFrom: config.policy.effectiveFrom,
        notes:
          'Pilot booking-change policy. Seeded by the composition root; publish a later version to change it.',
        rules: [
          {
            kind: 'action_enablement',
            ruleId: 'enable:booking.update',
            action: 'booking.update',
            description: 'Booking changes are enabled for this company.',
            enabled: true,
          },
          {
            kind: 'threshold',
            ruleId: 'threshold:booking.update:feeMinor',
            action: 'booking.update',
            description: 'A change fee above the approval threshold needs a supervisor.',
            field: 'feeMinor',
            threshold: { amountMinor: config.policy.approvalThresholdMinor, currency: 'AUD' },
            approverRole: config.policy.approverRole,
          },
          {
            kind: 'limit',
            ruleId: 'limit:booking.update:feeMinor',
            action: 'booking.update',
            description: 'A change fee above the pilot limit is refused.',
            field: 'feeMinor',
            maximum: { amountMinor: config.policy.feeLimitMinor, currency: 'AUD' },
          },
        ],
        escalations: [
          {
            destinationId: 'booking-approvals',
            kind: 'approval_queue',
            queueId: 'booking-approvals',
            approverRole: config.policy.approverRole,
            handoffReason: 'approval_required',
            appliesTo: { actions: ['booking.update'] },
          },
        ],
      },
    ],
  };

  await repository.savePolicy(document);
}

/** The registry the chat gateway evaluates proposals with. */
export function createPolicyRegistry(repository: MutablePolicyRepository): PolicyRegistry {
  return new PolicyRegistry(repository);
}

export type { PolicyDecision };
