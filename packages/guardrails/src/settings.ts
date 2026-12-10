import {
  CODE_CEILINGS,
  GUARD_DEFAULT_SETTINGS_REVISION,
  GUARD_DETECTOR_RELEASE,
  GUARD_PLACEHOLDERS,
  GUARD_RULESET_RELEASE,
  guardSettingsRevisionSchema,
  type GuardDirection,
  type GuardPiiClass,
  type GuardPiiHandling,
  type GuardSettingsRevision,
} from '@teekirol/shared-types';

/**
 * Scoped guard settings.
 *
 * A company publishes immutable revisions that may only *tighten* the code ceilings. An
 * explicitly absent first revision selects the code default (revision `0`), which is the
 * documented v1 profile. A malformed, unrecognized or unavailable revision is a fault and
 * must block, never fall back to the default.
 *
 * Each configurable PII class is scoped by company and direction, and every channel in that
 * direction shares the setting. A configurable class may be redacted or blocked; admitting
 * it is not a permitted value, so the floor holds even for a misconfigured administrator.
 * Payment credentials and verification secrets are not configurable and are always blocked.
 */

export const CONFIGURABLE_PII_CLASSES: readonly GuardPiiClass[] = [
  'email',
  'phone',
  'postal_address',
  'person_name',
];

export const GUARD_DIRECTIONS: readonly GuardDirection[] = ['inbound', 'outbound'];

export interface ResolvedGuardLimits {
  readonly messageBodyCodeUnits: number;
  readonly emailSubjectCodeUnits: number;
  readonly callbackEnvelopeBytes: number;
  readonly smsSegments: number;
  readonly challengeAttempts: number;
  readonly challengeLifetimeSeconds: number;
}

export interface ResolvedGuardSettings {
  /** `0` when no revision has been published and the code default applies. */
  readonly revision: number;
  readonly limits: ResolvedGuardLimits;
  readonly pii: Readonly<Record<GuardDirection, Readonly<Record<GuardPiiClass, GuardPiiHandling>>>>;
  readonly detectorRelease: typeof GUARD_DETECTOR_RELEASE;
  readonly rulesetRelease: typeof GUARD_RULESET_RELEASE;
  readonly placeholders: Readonly<Record<GuardPiiClass, string>>;
}

const DEFAULT_PII_HANDLING: Readonly<Record<GuardPiiClass, GuardPiiHandling>> = Object.freeze({
  email: 'redact',
  phone: 'redact',
  postal_address: 'redact',
  person_name: 'redact',
});

/** The code default profile (revision `0`): mask the configurable classes in both directions. */
export const DEFAULT_GUARD_SETTINGS: ResolvedGuardSettings = Object.freeze({
  revision: GUARD_DEFAULT_SETTINGS_REVISION,
  limits: Object.freeze({
    messageBodyCodeUnits: CODE_CEILINGS.messageBodyCodeUnits,
    emailSubjectCodeUnits: CODE_CEILINGS.emailSubjectCodeUnits,
    callbackEnvelopeBytes: CODE_CEILINGS.callbackEnvelopeBytes,
    smsSegments: CODE_CEILINGS.smsSegments,
    challengeAttempts: CODE_CEILINGS.challengeAttempts,
    challengeLifetimeSeconds: CODE_CEILINGS.challengeLifetimeSeconds,
  }),
  pii: Object.freeze({
    inbound: DEFAULT_PII_HANDLING,
    outbound: DEFAULT_PII_HANDLING,
  }),
  detectorRelease: GUARD_DETECTOR_RELEASE,
  rulesetRelease: GUARD_RULESET_RELEASE,
  placeholders: GUARD_PLACEHOLDERS,
});

/** Resolve a stored revision, or the code default when the company has never published. */
export function resolveGuardSettings(revision: GuardSettingsRevision | null): ResolvedGuardSettings {
  if (revision === null) return DEFAULT_GUARD_SETTINGS;
  const parsed = guardSettingsRevisionSchema.parse(revision);
  const pii = {
    inbound: { ...DEFAULT_PII_HANDLING },
    outbound: { ...DEFAULT_PII_HANDLING },
  } as Record<GuardDirection, Record<GuardPiiClass, GuardPiiHandling>>;
  for (const rule of parsed.pii) {
    pii[rule.direction][rule.piiClass] = rule.handling;
  }
  return {
    revision: parsed.revision,
    limits: {
      messageBodyCodeUnits:
        parsed.limits.messageBodyCodeUnits ?? CODE_CEILINGS.messageBodyCodeUnits,
      emailSubjectCodeUnits:
        parsed.limits.emailSubjectCodeUnits ?? CODE_CEILINGS.emailSubjectCodeUnits,
      callbackEnvelopeBytes:
        parsed.limits.callbackEnvelopeBytes ?? CODE_CEILINGS.callbackEnvelopeBytes,
      smsSegments: parsed.limits.smsSegments ?? CODE_CEILINGS.smsSegments,
      challengeAttempts: parsed.limits.challengeAttempts ?? CODE_CEILINGS.challengeAttempts,
      challengeLifetimeSeconds:
        parsed.limits.challengeLifetimeSeconds ?? CODE_CEILINGS.challengeLifetimeSeconds,
    },
    pii,
    detectorRelease: parsed.detectorRelease,
    rulesetRelease: GUARD_RULESET_RELEASE,
    placeholders: GUARD_PLACEHOLDERS,
  };
}

export type GuardSettingsErrorCode =
  | 'invalid_document'
  | 'unknown_field'
  | 'limit_above_ceiling'
  | 'unsupported_detector'
  | 'duplicate_pii_rule'
  | 'pii_coverage_incomplete';

export class GuardSettingsError extends Error {
  constructor(readonly code: GuardSettingsErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'GuardSettingsError';
  }
}

/**
 * Validate a revision before publication.
 *
 * The error detail names a field code or a class, never a value, so a rejected publication
 * cannot echo a submitted string into a log or a response body.
 */
export function assertPublishableGuardSettings(input: unknown): GuardSettingsRevision {
  const parsed = guardSettingsRevisionSchema.safeParse(input);
  if (!parsed.success) {
    const hasUnknownKey = parsed.error.issues.some((issue) => issue.code === 'unrecognized_keys');
    const hasCeilingIssue = parsed.error.issues.some(
      (issue) => issue.code === 'too_big' && issue.path.join('.').startsWith('limits'),
    );
    if (hasUnknownKey) {
      throw new GuardSettingsError('unknown_field', 'the revision carries a field the contract does not define');
    }
    if (hasCeilingIssue) {
      throw new GuardSettingsError('limit_above_ceiling', 'a configured limit is above the code ceiling');
    }
    throw new GuardSettingsError('invalid_document', 'the revision does not satisfy the guard settings contract');
  }

  const revision = parsed.data;
  if (revision.detectorRelease !== GUARD_DETECTOR_RELEASE) {
    throw new GuardSettingsError('unsupported_detector', 'the revision names an unsupported detector release');
  }

  const seen = new Set<string>();
  for (const rule of revision.pii) {
    const key = `${rule.direction}:${rule.piiClass}`;
    if (seen.has(key)) {
      throw new GuardSettingsError('duplicate_pii_rule', `the revision repeats the ${key} rule`);
    }
    seen.add(key);
  }
  for (const direction of GUARD_DIRECTIONS) {
    for (const piiClass of CONFIGURABLE_PII_CLASSES) {
      if (!seen.has(`${direction}:${piiClass}`)) {
        throw new GuardSettingsError(
          'pii_coverage_incomplete',
          `the revision does not configure ${direction}:${piiClass}`,
        );
      }
    }
  }
  return revision;
}

/** A complete PII rule set for the given handling, used by publish helpers and tests. */
export function completePiiRules(
  handling: (direction: GuardDirection, piiClass: GuardPiiClass) => GuardPiiHandling,
): GuardSettingsRevision['pii'] {
  const rules: GuardSettingsRevision['pii'] = [];
  for (const direction of GUARD_DIRECTIONS) {
    for (const piiClass of CONFIGURABLE_PII_CLASSES) {
      rules.push({ direction, piiClass, handling: handling(direction, piiClass) });
    }
  }
  return rules;
}
