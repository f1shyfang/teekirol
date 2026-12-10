import type {
  GuardDirection,
  GuardMatchCount,
  GuardOutcome,
  GuardReasonCode,
  GuardRuleUnit,
  ResolutionClaim,
} from '@teekirol/shared-types';
import { resolutionClaimSchema } from '@teekirol/shared-types';

import { evaluateContentPolicy, type ContentPolicyInput } from './content.js';
import { deterministicGuardId } from './ids.js';
import type { ResolvedGuardSettings } from './settings.js';

/**
 * Migration-time disposition for legacy content that was written before the guard existed.
 *
 * A legacy value carries no decision of its own, so it cannot be published as if it had one.
 * This module decides one stored value under the *current* strict settings and returns exactly
 * one of three typed dispositions:
 *
 * - `keep` — the value already satisfies the current rules, so nothing is written and no
 *   decision is appended;
 * - `sanitize` — the value can be published once the recognized personal detail is replaced by
 *   the fixed placeholder, and the sanitized projection is what may be stored;
 * - `quarantine` — the value cannot be published safely. It is replaced by a fixed, content-free
 *   representation that names nothing from the original, and the row keeps its primary key,
 *   its foreign keys and its dedupe columns so every association survives.
 *
 * A value that is *not a string* — a claim object, a details map, a summary list — is walked as
 * one candidate, bounded in depth, nodes and items. Its object keys are candidates too, because a
 * key is published text. One blocked leaf, an unpublishable key, an exact reference that would
 * change or a shape past the bounds quarantines the whole value rather than publishing the other
 * leaves, because a partially cleaned structured value can change what it means. A redacted
 * prose leaf still yields a `sanitize` of the same shape.
 *
 * Nothing here reads the clock, the environment or a random source, and nothing returns the
 * original text: the caller persists the disposition, and only the disposition.
 */

/**
 * The fixed representation a quarantined field is replaced with.
 *
 * It is deliberately constant and contains no part of the withheld value, so the stored row
 * cannot be used to compare or reconstruct the original. It is also what a repeated pass sees:
 * a second sanitation run reads this value, judges it clean and changes nothing.
 */
export const LEGACY_QUARANTINE_TEXT = '[withheld]';
/** The fixed template id a quarantined template reference becomes. */
export const LEGACY_QUARANTINE_TEMPLATE_ID = 'withheld';
/** The bounded sentence a reader is shown in place of a quarantined value. */
export const LEGACY_WITHHELD_STATUS = 'Details withheld under the current content policy.';

/**
 * The neutral claim a stored reply falls back to when its own claim cannot be published.
 *
 * `none` asserts nothing about the outcome, so it is the only honest projection of a claim the
 * platform cannot read as written.
 */
export const LEGACY_NEUTRAL_RESOLUTION_CLAIM = { kind: 'none' } as const;

/**
 * The safe ordinary-read projection of one stored `resolutionClaim`.
 *
 * A reply written before the guard existed can hold a claim this build cannot publish: the
 * sanitation pass withholds an unsafe claim as the fixed marker string, and a claim whose shape
 * was never valid — an unknown key, a missing field, a stale literal — still fails the contract
 * even after its prose was redacted. The row itself must stay readable, because the message, its
 * case link and its successor records are real; only the unreadable assertion is dropped.
 *
 * The supported claim is returned exactly when it parses as one of the contract's claims *and*
 * the stored kind column agrees with it. Otherwise the reader is served the neutral claim, which
 * claims nothing, and the stored row is left untouched for the append-only history and the
 * quarantine record.
 */
export function projectStoredResolutionClaim(
  claim: unknown,
  claimKind?: string | null,
): ResolutionClaim {
  const parsed = resolutionClaimSchema.safeParse(claim);
  if (!parsed.success) return { ...LEGACY_NEUTRAL_RESOLUTION_CLAIM };
  if (claimKind !== undefined && claimKind !== null && claimKind !== parsed.data.kind) {
    return { ...LEGACY_NEUTRAL_RESOLUTION_CLAIM };
  }
  return parsed.data;
}

/** Why a legacy value has no decision of its own. */
export const LEGACY_UNCHECKED_REASON: GuardReasonCode = 'legacy_unchecked';

export type LegacyEntityKind =
  | 'case_message'
  | 'service_case'
  | 'handoff'
  | 'audit_event';

export type LegacyFieldKind = 'body' | 'subject' | 'summary' | 'template' | 'structured';

export interface LegacyFieldDecision {
  /** What to do with the stored value. */
  readonly disposition: 'keep' | 'sanitize' | 'quarantine';
  /**
   * The value to persist, and only the value to persist: the sanitized projection, the fixed
   * quarantine representation, or the original when nothing changes.
   */
  readonly value: string | unknown;
  /** The typed outcome recorded on the migration-time decision. */
  readonly outcome: GuardOutcome;
  readonly winningRule: GuardReasonCode;
  readonly reasonCodes: readonly GuardReasonCode[];
  readonly checkedRules: readonly GuardReasonCode[];
  readonly matchCounts: readonly GuardMatchCount[];
  readonly ruleUnit?: GuardRuleUnit;
}

/**
 * A stable, content-free identifier for the migration-time decision about one stored field.
 *
 * It names the company, the table, the row's primary key and the field. None of those is
 * derived from the value, so the same row and field always produce the same logical request and
 * a repeated pass appends no second decision.
 */
export function legacyFieldLogicalRequestId(
  companyId: string,
  entity: LegacyEntityKind,
  targetId: string,
  field: string,
): string {
  return deterministicGuardId('legacy-sanitation', [companyId, entity, targetId, field]);
}

export interface LegacyFieldInput {
  readonly settings: ResolvedGuardSettings;
  readonly direction: GuardDirection;
  readonly kind: LegacyFieldKind;
  readonly value: unknown;
  /** Synthetic proof values that must never be published, matched literally only. */
  readonly configuredProofs?: readonly string[];
  /** Terms whose substitution would change meaning; quarantine rather than mask. */
  readonly protectedTerms?: readonly string[];
}

/**
 * Every string leaf of one stored value, in document order.
 *
 * The order matches `mapLeaves`, which is what pairs a leaf with its own decision. Sorting here
 * and not there would apply one leaf's projection to another leaf's position.
 */
function stringLeaves(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap((item) => stringLeaves(item));
  if (value !== null && typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>).flatMap((key) =>
      stringLeaves((value as Record<string, unknown>)[key]),
    );
  }
  return [];
}

/** Bounds for walking one stored structured value. A larger shape is withheld, never truncated. */
const MAX_STRUCTURED_DEPTH = 6;
const MAX_STRUCTURED_NODES = 500;
const MAX_STRUCTURED_ITEMS = 200;

/**
 * Keys whose value names a thing rather than describes it.
 *
 * A stored reference, an evidence id or an amount is exact: replacing a detail inside it would
 * publish a reference to something the original never named. Such a value is therefore withheld
 * as a whole, while a prose summary under any other key is sanitized in place.
 */
const GROUNDED_KEY =
  /^(id|ids|ref|refs|.*Id|.*Ids|.*Ref|.*Refs|.*_id|reference|referenceId|evidence|evidenceRef|claimId|operationId|proposalId|quoteId|externalRef|resourceId|link|url|uri|address|destination|target|amount|price|currency|code|token)$/;

function isGroundedKey(key: string | null): boolean {
  return key !== null && GROUNDED_KEY.test(key);
}

interface StructuredWalk {
  /** One entry per string leaf, in document order, with the key that holds it. */
  readonly leaves: readonly { readonly key: string | null; readonly text: string }[];
  /** Every object key, in document order: a key is text a reader can see. */
  readonly keys: readonly string[];
  /** A shape past the bounds: the value is withheld rather than partially inspected. */
  readonly overflow: boolean;
}

/**
 * Walk a stored value once, bounded.
 *
 * The walk reports the keys as well as the values, because a key is published text in its own
 * right and the previous helper inspected only string values. Exceeding a bound is not a partial
 * result: `overflow` means the shape was not fully inspected, so the caller withholds it.
 */
function walkStructured(value: unknown): StructuredWalk {
  const leaves: { key: string | null; text: string }[] = [];
  const keys: string[] = [];
  let nodes = 0;
  let overflow = false;

  const visit = (node: unknown, key: string | null, depth: number): void => {
    if (overflow) return;
    nodes += 1;
    if (nodes > MAX_STRUCTURED_NODES || depth > MAX_STRUCTURED_DEPTH) {
      overflow = true;
      return;
    }
    if (typeof node === 'string') {
      leaves.push({ key, text: node });
      return;
    }
    if (Array.isArray(node)) {
      if (node.length > MAX_STRUCTURED_ITEMS) {
        overflow = true;
        return;
      }
      for (const item of node) visit(item, key, depth + 1);
      return;
    }
    if (node !== null && typeof node === 'object') {
      const names = Object.keys(node as Record<string, unknown>);
      if (names.length > MAX_STRUCTURED_ITEMS) {
        overflow = true;
        return;
      }
      for (const name of names) {
        keys.push(name);
        visit((node as Record<string, unknown>)[name], name, depth + 1);
      }
    }
  };

  visit(value, null, 0);
  return { leaves, keys, overflow };
}

/** True when this stored value is already the fixed representation a withheld field holds. */
function isWithheld(value: unknown): boolean {
  if (typeof value === 'string') {
    return value === LEGACY_QUARANTINE_TEXT || value === LEGACY_QUARANTINE_TEMPLATE_ID;
  }
  if (Array.isArray(value)) return value.length === 1 && isWithheld(value[0]);
  return false;
}

/** The same codes in a stable order, so a repeated pass records an identical document. */
function sortedCodes(codes: readonly GuardReasonCode[]): GuardReasonCode[] {
  return [...new Set(codes)].sort();
}

/** The same shape with every string leaf replaced by its redacted projection. */
function mapLeaves(value: unknown, redact: (leaf: string) => string): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((item) => mapLeaves(item, redact));
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source)) out[key] = mapLeaves(source[key], redact);
    return out;
  }
  return value;
}

/**
 * Decide one stored legacy value.
 *
 * The size ceilings are not re-applied: a legacy `text` column was already capped by the column
 * itself, and a value that is over the current ceiling is not made publishable by quarantine,
 * so it is quarantined on the content rule that actually applies. A template reference and a
 * `summary` field are treated as candidates in their own right, because both reach a customer.
 *
 * Three rules keep a structured value's meaning intact:
 *
 * - A shape past the traversal bounds is withheld, never partially inspected.
 * - Every object key is a candidate too: a key is published text, and a key that would need a
 *   replacement cannot be masked without renaming the field, so the value is withheld.
 * - A leaf under a grounded key — a reference, an evidence id, an amount — is exact. If it would
 *   change, the whole value is withheld instead of publishing a reference to something else.
 *
 * The fixed representation is what a repeated scan reads: it is recognised and left alone, so a
 * second pass neither rewrites the row nor appends a second disposition.
 */
export function decideLegacyField(input: LegacyFieldInput): LegacyFieldDecision {
  // A template reference names an approved rendering rather than carrying prose. It cannot be
  // checked as text, so an unvalidated legacy value is withheld.
  if (input.kind === 'template') {
    const text = typeof input.value === 'string' ? input.value : null;
    if (text === null || text.length === 0 || isWithheld(text)) {
      return {
        disposition: 'keep',
        value: input.value,
        outcome: 'allow',
        winningRule: 'allowed',
        reasonCodes: ['allowed'],
        checkedRules: ['allowed'],
        matchCounts: [],
      };
    }
    return quarantine(LEGACY_QUARANTINE_TEMPLATE_ID, LEGACY_UNCHECKED_REASON, [
      LEGACY_UNCHECKED_REASON,
    ]);
  }

  if (isWithheld(input.value) && stringLeaves(input.value).length === 1) {
    // Already the fixed representation this pass writes. Judging it again would rewrite the row
    // and append a second disposition for the same withheld value.
    return {
      disposition: 'keep',
      value: input.value,
      outcome: 'allow',
      winningRule: 'allowed',
      reasonCodes: ['allowed'],
      checkedRules: ['allowed'],
      matchCounts: [],
    };
  }

  const walk = walkStructured(input.value);
  if (walk.overflow) {
    return quarantine(LEGACY_QUARANTINE_TEXT, LEGACY_UNCHECKED_REASON, [LEGACY_UNCHECKED_REASON]);
  }

  // A key that cannot be published unchanged withholds the value: renaming a field changes what
  // the document says, and masking a key is not a meaningful projection.
  const keyDecisions = walk.keys.map((key) => ({ key, decision: decideText(input, key) }));
  const unsafeKey = keyDecisions.find((entry) => entry.decision.outcome !== 'allow');
  if (unsafeKey !== undefined) {
    return quarantine(
      LEGACY_QUARANTINE_TEXT,
      unsafeKey.decision.winningRule,
      unsafeKey.decision.reasonCodes,
      unsafeKey.decision.matchCounts,
    );
  }

  const leaves = walk.leaves;
  if (leaves.length === 0) {
    return {
      disposition: 'keep',
      value: input.value,
      outcome: 'allow',
      winningRule: 'allowed',
      reasonCodes: ['allowed'],
      checkedRules: ['allowed'],
      matchCounts: [],
    };
  }

  const decisions = leaves.map((leaf) => decideText(input, leaf.text));
  const blocked = decisions.filter((decision) => decision.outcome === 'block');
  if (blocked.length > 0) {
    const reasonCodes = sortedCodes(blocked.flatMap((decision) => decision.reasonCodes));
    return quarantine(
      LEGACY_QUARANTINE_TEXT,
      blocked[0]?.winningRule ?? LEGACY_UNCHECKED_REASON,
      reasonCodes,
      blocked.flatMap((decision) => decision.matchCounts),
    );
  }

  // A grounded leaf is a reference or an exact value: a projection of it names something the
  // original did not, so the value is withheld as a whole rather than published half-corrected.
  const groundedChange = leaves.findIndex(
    (leaf, index) => isGroundedKey(leaf.key) && decisions[index]?.outcome !== 'allow',
  );
  if (groundedChange >= 0) {
    const decision = decisions[groundedChange];
    return quarantine(
      LEGACY_QUARANTINE_TEXT,
      decision?.winningRule ?? LEGACY_UNCHECKED_REASON,
      decision?.reasonCodes ?? [LEGACY_UNCHECKED_REASON],
      decision?.matchCounts ?? [],
    );
  }

  const redacted = decisions.filter((decision) => decision.outcome === 'redact');
  if (redacted.length === 0) {
    return {
      disposition: 'keep',
      value: input.value,
      outcome: 'allow',
      winningRule: 'allowed',
      reasonCodes: ['allowed'],
      checkedRules: sortedCodes(decisions.flatMap((decision) => decision.checkedRules)),
      matchCounts: [],
    };
  }

  // The stored value keeps its shape: every leaf is projected independently, and a leaf that
  // was already clean is written back unchanged.
  let index = 0;
  const projected = mapLeaves(input.value, (leaf) => {
    const decision = decisions[index];
    index += 1;
    return decision?.projectedText ?? leaf;
  });
  return {
    disposition: 'sanitize',
    value: projected,
    outcome: 'redact',
    winningRule: redacted[0]?.winningRule ?? 'pii_email',
    reasonCodes: sortedCodes(redacted.flatMap((decision) => decision.reasonCodes)),
    checkedRules: sortedCodes(decisions.flatMap((decision) => decision.checkedRules)),
    matchCounts: redacted.flatMap((decision) => decision.matchCounts),
  };
}

interface TextDecision {
  readonly outcome: GuardOutcome;
  readonly winningRule: GuardReasonCode;
  readonly reasonCodes: readonly GuardReasonCode[];
  readonly checkedRules: readonly GuardReasonCode[];
  readonly matchCounts: readonly GuardMatchCount[];
  readonly projectedText?: string;
}

function decideText(input: LegacyFieldInput, text: string): TextDecision {
  const policyInput: ContentPolicyInput = {
    settings: input.settings,
    direction: input.direction,
    text,
    ...(input.configuredProofs === undefined ? {} : { configuredProofs: input.configuredProofs }),
    ...(input.protectedTerms === undefined ? {} : { protectedTerms: input.protectedTerms }),
  };
  const result = evaluateContentPolicy(policyInput);
  return {
    outcome: result.outcome,
    winningRule: result.winningRule ?? 'allowed',
    reasonCodes: result.reasonCodes,
    checkedRules: result.checkedRules,
    matchCounts: result.matchCounts,
    ...(result.fields === undefined ? {} : { projectedText: result.fields.text }),
  };
}

function quarantine(
  value: unknown,
  winningRule: GuardReasonCode,
  reasonCodes: readonly GuardReasonCode[],
  matchCounts: readonly GuardMatchCount[] = [],
): LegacyFieldDecision {
  return {
    disposition: 'quarantine',
    value,
    outcome: 'block',
    winningRule,
    reasonCodes,
    checkedRules: sortedCodes([...reasonCodes, LEGACY_UNCHECKED_REASON]),
    matchCounts,
  };
}

/**
 * The columns a field name may refer to.
 *
 * The sanitation batch builds SQL from a fixed allowlist rather than from input, so a field
 * name can never become an identifier the caller chose.
 */
interface LegacyFieldSpec {
  readonly field: string;
  readonly kind: LegacyFieldKind;
}

export const LEGACY_FIELDS: Readonly<Record<LegacyEntityKind, readonly LegacyFieldSpec[]>> =
  Object.freeze({
    case_message: Object.freeze<LegacyFieldSpec[]>([
      { field: 'text', kind: 'body' },
      { field: 'templateId', kind: 'template' },
      { field: 'resolutionClaim', kind: 'structured' },
    ]),
    service_case: Object.freeze<LegacyFieldSpec[]>([
      { field: 'requestSummary', kind: 'summary' },
      { field: 'requestDetails', kind: 'structured' },
    ]),
    handoff: Object.freeze<LegacyFieldSpec[]>([
      { field: 'summaryRequest', kind: 'body' },
      { field: 'summaryNextStep', kind: 'summary' },
    ]),
    audit_event: Object.freeze<LegacyFieldSpec[]>([{ field: 'details', kind: 'structured' }]),
  });
