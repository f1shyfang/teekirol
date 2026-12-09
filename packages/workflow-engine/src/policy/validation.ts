import {
  actionKindSchema,
  channelSchema,
  explanationSchema,
  findVerificationSecrets,
  handoffReasonSchema,
  moneySchema,
  policyVersionSchema,
  shortTextSchema,
  timestampSchema,
  uuidSchema,
} from '@teekirol/shared-types';

import { POLICY_DOCUMENT_FORMAT, type CompanyPolicyDocument, type PolicyRule, type PolicyVersion } from './types.js';

/**
 * Validation of company policy documents.
 *
 * Configuration is rejected rather than repaired: an unknown rule kind, a duplicate
 * rule id, a threshold without a role, or a version that starts before an existing one
 * would otherwise silently change how decisions are made. Everything is checked when
 * the document is stored and again when it is loaded, so a hand-edited row cannot
 * reach the evaluator.
 */

export interface PolicyValidationIssue {
  readonly path: string;
  readonly message: string;
}

export class PolicyDocumentError extends Error {
  readonly issues: readonly PolicyValidationIssue[];

  constructor(issues: readonly PolicyValidationIssue[], label = 'policy document') {
    super(`${label} is not valid: ${issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}`);
    this.name = 'PolicyDocumentError';
    this.issues = issues;
  }
}

/** Structural parser shape satisfied by the shared zod schemas. */
interface Parser<T> {
  safeParse(value: unknown):
    | { readonly success: true; readonly data: T }
    | { readonly success: false; readonly error: { readonly issues: readonly { readonly message: string }[] } };
}

const ESCALATION_KINDS = new Set(['approval_queue', 'operator_queue', 'escrow']);
const DENY_REASON_CODES = new Set(['policy_denied', 'ineligible_resource']);

function check<T>(schema: Parser<T>, value: unknown, path: string, issues: PolicyValidationIssue[]): T | null {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  issues.push({
    path,
    message: parsed.error.issues.map((issue) => issue.message).join(', ') || 'is not valid',
  });
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/** Latest instant first; equal starts are a configuration conflict. */
function compareVersionsDescending(left: PolicyVersion, right: PolicyVersion): number {
  if (left.effectiveFrom > right.effectiveFrom) return -1;
  if (left.effectiveFrom < right.effectiveFrom) return 1;
  return left.version < right.version ? -1 : left.version > right.version ? 1 : 0;
}

export function validatePolicyDocument(value: unknown): readonly PolicyValidationIssue[] {
  const issues: PolicyValidationIssue[] = [];
  if (!isRecord(value)) return [{ path: 'policy', message: 'must be an object' }];

  if (value.format !== POLICY_DOCUMENT_FORMAT) {
    issues.push({ path: 'policy.format', message: `must be ${POLICY_DOCUMENT_FORMAT}` });
  }
  check(uuidSchema, value.companyId, 'policy.companyId', issues);
  check(shortTextSchema, value.policyId, 'policy.policyId', issues);

  const scope = value.scope;
  if (!isRecord(scope)) {
    issues.push({ path: 'policy.scope', message: 'must be an object' });
  } else {
    const actions = scope.actions;
    if (!Array.isArray(actions) || actions.length === 0) {
      issues.push({ path: 'policy.scope.actions', message: 'must list at least one action' });
    } else {
      const seen = new Set<string>();
      actions.forEach((action, index) => {
        const parsed = check(actionKindSchema, action, `policy.scope.actions[${index}]`, issues);
        if (parsed !== null) {
          if (seen.has(parsed)) {
            issues.push({ path: `policy.scope.actions[${index}]`, message: `${parsed} is listed twice` });
          }
          seen.add(parsed);
        }
      });
    }
  }

  // A document with no versions is a scaffold: it is valid to store, and every
  // evaluation against it fails closed to `review` because no version is in effect.
  const versions = value.versions;
  if (!Array.isArray(versions)) {
    issues.push({ path: 'policy.versions', message: 'must be an array of versions' });
    return issues;
  }

  const seenVersions = new Set<string>();
  const seenStarts = new Set<string>();

  versions.forEach((raw, versionIndex) => {
    const base = `policy.versions[${versionIndex}]`;
    if (!isRecord(raw)) {
      issues.push({ path: base, message: 'must be an object' });
      return;
    }
    const version = check(policyVersionSchema, raw.version, `${base}.version`, issues);
    if (version !== null) {
      if (seenVersions.has(version)) {
        issues.push({ path: `${base}.version`, message: `version ${version} is published twice` });
      }
      seenVersions.add(version);
    }
    const effectiveFrom = check(timestampSchema, raw.effectiveFrom, `${base}.effectiveFrom`, issues);
    if (effectiveFrom !== null) {
      if (seenStarts.has(effectiveFrom)) {
        issues.push({
          path: `${base}.effectiveFrom`,
          message: 'two versions start at the same instant, so the applicable version is ambiguous',
        });
      }
      seenStarts.add(effectiveFrom);
    }
    if (raw.effectiveUntil !== undefined) {
      const effectiveUntil = check(timestampSchema, raw.effectiveUntil, `${base}.effectiveUntil`, issues);
      if (effectiveUntil !== null && effectiveFrom !== null && effectiveUntil <= effectiveFrom) {
        issues.push({ path: `${base}.effectiveUntil`, message: 'must be after effectiveFrom' });
      }
    }
    if (raw.notes !== undefined) check(shortTextSchema, raw.notes, `${base}.notes`, issues);

    const rules = raw.rules;
    if (!Array.isArray(rules)) {
      issues.push({ path: `${base}.rules`, message: 'must be an array' });
    } else {
      const seenRuleIds = new Set<string>();
      rules.forEach((rule, ruleIndex) => {
        const at = `${base}.rules[${ruleIndex}]`;
        validateRule(rule, at, seenRuleIds, issues);
      });
    }

    const escalations = raw.escalations;
    if (!Array.isArray(escalations)) {
      issues.push({ path: `${base}.escalations`, message: 'must be an array' });
    } else {
      const seenDestinations = new Set<string>();
      escalations.forEach((destination, index) => {
        validateEscalationDestination(destination, `${base}.escalations[${index}]`, seenDestinations, issues);
      });
    }

  });

  for (const path of findVerificationSecrets(value)) {
    issues.push({ path, message: 'verification secrets and full card numbers must not be stored in policy configuration' });
  }

  return issues;
}

function validateRule(value: unknown, path: string, seenRuleIds: Set<string>, issues: PolicyValidationIssue[]): void {
  if (!isRecord(value)) {
    issues.push({ path, message: 'must be an object' });
    return;
  }
  const ruleId = check(shortTextSchema, value.ruleId, `${path}.ruleId`, issues);
  if (ruleId !== null) {
    if (seenRuleIds.has(ruleId)) {
      issues.push({ path: `${path}.ruleId`, message: `rule id ${ruleId} is used twice in this version` });
    }
    seenRuleIds.add(ruleId);
  }
  check(actionKindSchema, value.action, `${path}.action`, issues);
  check(explanationSchema, value.description, `${path}.description`, issues);

  if (value.conditions !== undefined) {
    if (!isRecord(value.conditions)) {
      issues.push({ path: `${path}.conditions`, message: 'must be an object' });
    } else {
      if (value.conditions.region !== undefined) {
        check(shortTextSchema, value.conditions.region, `${path}.conditions.region`, issues);
      }
      if (value.conditions.parameters !== undefined && !isRecord(value.conditions.parameters)) {
        issues.push({ path: `${path}.conditions.parameters`, message: 'must be an object' });
      }
    }
  }

  const kind = value.kind;
  if (typeof kind !== 'string') {
    issues.push({ path: `${path}.kind`, message: 'must name a rule kind' });
    return;
  }

  switch (kind) {
    case 'action_enablement':
      if (typeof value.enabled !== 'boolean') {
        issues.push({ path: `${path}.enabled`, message: 'must be a boolean' });
      }
      return;
    case 'threshold': {
      check(shortTextSchema, value.field, `${path}.field`, issues);
      check(moneySchema, value.threshold, `${path}.threshold`, issues);
      check(shortTextSchema, value.approverRole, `${path}.approverRole`, issues);
      if (value.currencyField !== undefined) {
        check(shortTextSchema, value.currencyField, `${path}.currencyField`, issues);
      }
      return;
    }
    case 'limit': {
      check(shortTextSchema, value.field, `${path}.field`, issues);
      check(moneySchema, value.maximum, `${path}.maximum`, issues);
      if (value.currencyField !== undefined) {
        check(shortTextSchema, value.currencyField, `${path}.currencyField`, issues);
      }
      return;
    }
    case 'parameter_authorization': {
      if (!isRecord(value.parameters) || Object.keys(value.parameters).length === 0) {
        issues.push({ path: `${path}.parameters`, message: 'must list the exact parameters that are authorized' });
      }
      check(shortTextSchema, value.authorizedBy, `${path}.authorizedBy`, issues);
      if (value.expiresAt !== undefined) {
        check(timestampSchema, value.expiresAt, `${path}.expiresAt`, issues);
      }
      return;
    }
    case 'deny': {
      if (value.reasonCode !== undefined && !DENY_REASON_CODES.has(value.reasonCode as string)) {
        issues.push({ path: `${path}.reasonCode`, message: 'must be policy_denied or ineligible_resource' });
      }
      return;
    }
    default:
      issues.push({ path: `${path}.kind`, message: `unknown rule kind ${kind}` });
  }
}

function validateEscalationDestination(
  value: unknown,
  path: string,
  seenDestinations: Set<string>,
  issues: PolicyValidationIssue[],
): void {
  if (!isRecord(value)) {
    issues.push({ path, message: 'must be an object' });
    return;
  }
  const destinationId = check(shortTextSchema, value.destinationId, `${path}.destinationId`, issues);
  if (destinationId !== null) {
    if (seenDestinations.has(destinationId)) {
      issues.push({ path: `${path}.destinationId`, message: `destination ${destinationId} is defined twice` });
    }
    seenDestinations.add(destinationId);
  }
  if (!ESCALATION_KINDS.has(value.kind as string)) {
    issues.push({ path: `${path}.kind`, message: 'must be approval_queue, operator_queue or escrow' });
  }
  check(shortTextSchema, value.queueId, `${path}.queueId`, issues);
  check(handoffReasonSchema, value.handoffReason, `${path}.handoffReason`, issues);
  if (value.approverRole !== undefined) {
    check(shortTextSchema, value.approverRole, `${path}.approverRole`, issues);
  }
  if ((value.kind === 'approval_queue' || value.kind === 'escrow') && value.approverRole === undefined) {
    issues.push({ path: `${path}.approverRole`, message: 'is required for an approval queue or an escrow destination' });
  }
  if (value.notificationChannel !== undefined) {
    check(channelSchema, value.notificationChannel, `${path}.notificationChannel`, issues);
  }
  if (value.slaMinutes !== undefined && !isPositiveInteger(value.slaMinutes)) {
    issues.push({ path: `${path}.slaMinutes`, message: 'must be a positive whole number of minutes' });
  }
  const appliesTo = value.appliesTo;
  if (!isRecord(appliesTo)) {
    issues.push({ path: `${path}.appliesTo`, message: 'must be an object' });
    return;
  }
  const actions = appliesTo.actions;
  if (actions !== undefined) {
    if (!Array.isArray(actions)) {
      issues.push({ path: `${path}.appliesTo.actions`, message: 'must be an array' });
    } else {
      actions.forEach((action, index) => {
        check(actionKindSchema, action, `${path}.appliesTo.actions[${index}]`, issues);
      });
    }
  }
  const regions = appliesTo.regions;
  if (regions !== undefined) {
    if (!Array.isArray(regions)) {
      issues.push({ path: `${path}.appliesTo.regions`, message: 'must be an array' });
    } else {
      regions.forEach((region, index) => {
        check(shortTextSchema, region, `${path}.appliesTo.regions[${index}]`, issues);
      });
    }
  }
  const reasonCodes = appliesTo.reasonCodes;
  if (reasonCodes !== undefined) {
    if (!Array.isArray(reasonCodes)) {
      issues.push({ path: `${path}.appliesTo.reasonCodes`, message: 'must be an array' });
    } else {
      reasonCodes.forEach((code, index) => {
        if (typeof code !== 'string') {
          issues.push({ path: `${path}.appliesTo.reasonCodes[${index}]`, message: 'must be a reason code' });
        }
      });
    }
  }
}

/** Parse a stored document, throwing with every issue rather than returning a partial policy. */
export function assertValidPolicyDocument(value: unknown, label = 'policy document'): CompanyPolicyDocument {
  const issues = validatePolicyDocument(value);
  if (issues.length > 0) throw new PolicyDocumentError(issues, label);
  return value as CompanyPolicyDocument;
}

/** The version in effect at `at`, or `null` when none started yet. */
export function resolveEffectiveVersion(
  document: CompanyPolicyDocument,
  at: string,
): { readonly version: PolicyVersion } | { readonly conflict: readonly PolicyVersion[] } | null {
  const candidates = document.versions
    .filter((version) => version.effectiveFrom <= at && (version.effectiveUntil === undefined || at < version.effectiveUntil))
    .slice()
    .sort(compareVersionsDescending);
  if (candidates.length === 0) return null;
  const [first, second] = candidates;
  if (second !== undefined && second.effectiveFrom === first.effectiveFrom) {
    return { conflict: candidates.filter((version) => version.effectiveFrom === first.effectiveFrom) };
  }
  return { version: first };
}

/** Rules of a version with a stable order, independent of how the document was written. */
export function orderedRules(version: PolicyVersion): readonly PolicyRule[] {
  return version.rules.slice().sort((left, right) => (left.ruleId < right.ruleId ? -1 : left.ruleId > right.ruleId ? 1 : 0));
}
