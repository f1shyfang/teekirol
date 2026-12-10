import type { ConversationScope } from '@teekirol/db';

import { decodeCredentialSecret } from './credential.js';
import { isCanonicalUuid } from './identifiers.js';
import { createVersionedKeyring, type VersionedKeyEntry, type VersionedKeyring } from './keyring.js';
import { parseWireScopeList, toPrismaScope } from './scopes.js';

/**
 * The dedicated fixture configuration for the Conversations surface.
 *
 * This module is the only place the Conversations code reads the environment, and it reads it
 * once: every value is validated here and then passed explicitly to the component that needs
 * it. Nothing falls back to a default credential, a generated key or a shared secret.
 *
 * The posture is explicit and fixture-only. This is an offline local provisioning and service
 * configuration: there is no public provisioning endpoint, and this loader deliberately does not
 * decide the *effective* company, endpoint or loopback guard. The phase 4 startup validates those
 * against the running composition before any route is mounted, so this loader stays usable by
 * the offline provisioner and by the services it feeds.
 *
 * The credential keyring and the subject keyring are independent: they are read from separate
 * variables and the loader refuses to accept the same secret material in both.
 *
 * Retention is deliberately not read here. The spec publishes one deadline — a conversation
 * retires 30 UTC days after creation — and the start service owns it, so no environment value
 * and no composition option can shorten or lengthen it. The start retry bound is the one
 * operational value this loader admits, and only within 1–5 attempts.
 */

export const CONVERSATION_FIXTURE_POSTURE = 'local_fixture' as const;

export type ConversationFixturePosture = typeof CONVERSATION_FIXTURE_POSTURE;

/** Every variable this module reads. Named once so a boot failure can name the right one. */
export const CONVERSATION_FIXTURE_ENV = {
  posture: 'CONVERSATIONS_FIXTURE_POSTURE',
  companyId: 'CONVERSATIONS_FIXTURE_COMPANY_ID',
  endpoint: 'CONVERSATIONS_FIXTURE_ENDPOINT',
  scopeCeiling: 'CONVERSATIONS_FIXTURE_SCOPE_CEILING',
  credentialKeys: 'CONVERSATIONS_CREDENTIAL_DIGEST_KEYS',
  credentialCurrent: 'CONVERSATIONS_CREDENTIAL_DIGEST_CURRENT',
  subjectKeys: 'CONVERSATIONS_SUBJECT_KEYS',
  subjectCurrent: 'CONVERSATIONS_SUBJECT_CURRENT',
  provisioningFile: 'CONVERSATIONS_PROVISIONING_FILE',
  retryLimit: 'CONVERSATIONS_START_RETRY_LIMIT',
} as const;

export interface ConversationFixtureConfig {
  readonly posture: ConversationFixturePosture;
  /** The one company this composition serves; a principal cannot name another. */
  readonly companyId: string;
  /** The configured web-chat-backed fixture endpoint every principal and kid is pinned to. */
  readonly endpoint: string;
  /** The widest scope set a principal of this composition may ever hold. */
  readonly scopeCeiling: readonly ConversationScope[];
  readonly credentialKeys: VersionedKeyring;
  readonly subjectKeys: VersionedKeyring;
  /** The offline provisioning file, if one is configured for this composition. */
  readonly provisioningFile: string | null;
  /** Attempts one start may take, 1–5, before it answers `503 temporarily_unavailable`. */
  readonly startRetryLimit: number;
}

export class ConversationFixtureConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`the Conversations fixture configuration is invalid:\n- ${issues.join('\n- ')}`);
    this.name = 'ConversationFixtureConfigError';
    this.issues = [...issues];
  }
}

const ENDPOINT_PATTERN = /^[A-Za-z0-9_.:-]{1,120}$/;
const DEFAULT_RETRY_LIMIT = 3;
const MIN_RETRY_LIMIT = 1;
const MAX_RETRY_LIMIT = 5;

export function loadConversationFixtureConfig(
  env: NodeJS.ProcessEnv = process.env,
): ConversationFixtureConfig {
  const issues: string[] = [];

  const posture = env[CONVERSATION_FIXTURE_ENV.posture]?.trim() ?? '';
  if (posture !== CONVERSATION_FIXTURE_POSTURE) {
    issues.push(
      `${CONVERSATION_FIXTURE_ENV.posture} must be ${JSON.stringify(CONVERSATION_FIXTURE_POSTURE)}: the Conversations surface has no non-fixture posture in this release`,
    );
  }

  const companyId = env[CONVERSATION_FIXTURE_ENV.companyId]?.trim() ?? '';
  if (!isCanonicalUuid(companyId)) {
    issues.push(`${CONVERSATION_FIXTURE_ENV.companyId} must be a canonical lowercase UUID`);
  }

  const endpoint = env[CONVERSATION_FIXTURE_ENV.endpoint]?.trim() ?? '';
  if (!ENDPOINT_PATTERN.test(endpoint)) {
    issues.push(
      `${CONVERSATION_FIXTURE_ENV.endpoint} must be 1-120 characters of [A-Za-z0-9_.:-]`,
    );
  }

  const ceilingRaw = env[CONVERSATION_FIXTURE_ENV.scopeCeiling]?.trim() ?? '';
  const scopeCeiling: ConversationScope[] = [];
  if (ceilingRaw === '') {
    issues.push(`${CONVERSATION_FIXTURE_ENV.scopeCeiling} is required: a principal holds an explicit ceiling`);
  } else {
    try {
      for (const wire of parseWireScopeList(ceilingRaw)) {
        const stored = toPrismaScope(wire);
        if (stored !== null && !scopeCeiling.includes(stored)) scopeCeiling.push(stored);
      }
    } catch {
      issues.push(
        `${CONVERSATION_FIXTURE_ENV.scopeCeiling} must list conversations:start, conversations:send, conversations:read and/or conversations:verify`,
      );
    }
    if (scopeCeiling.length === 0) {
      issues.push(`${CONVERSATION_FIXTURE_ENV.scopeCeiling} must name at least one scope`);
    }
  }

  const credentialKeys = readKeyring(
    env,
    CONVERSATION_FIXTURE_ENV.credentialKeys,
    CONVERSATION_FIXTURE_ENV.credentialCurrent,
    issues,
  );
  const subjectKeys = readKeyring(
    env,
    CONVERSATION_FIXTURE_ENV.subjectKeys,
    CONVERSATION_FIXTURE_ENV.subjectCurrent,
    issues,
  );
  if (credentialKeys !== null && subjectKeys !== null) {
    for (const [version, material] of credentialKeys.material) {
      for (const [otherVersion, other] of subjectKeys.material) {
        if (material.equals(other)) {
          issues.push(
            `${CONVERSATION_FIXTURE_ENV.credentialKeys} (${version}) and ${CONVERSATION_FIXTURE_ENV.subjectKeys} (${otherVersion}) must not share secret material: credential digests and subject aliases are separate domains`,
          );
        }
      }
    }
  }

  const retryLimit = positiveInteger(
    env[CONVERSATION_FIXTURE_ENV.retryLimit],
    DEFAULT_RETRY_LIMIT,
    CONVERSATION_FIXTURE_ENV.retryLimit,
    MIN_RETRY_LIMIT,
    MAX_RETRY_LIMIT,
    issues,
  );

  const provisioningFile = env[CONVERSATION_FIXTURE_ENV.provisioningFile]?.trim() ?? '';

  if (issues.length > 0) throw new ConversationFixtureConfigError(issues);
  if (credentialKeys === null || subjectKeys === null) {
    // Unreachable: a null ring always records an issue above.
    throw new ConversationFixtureConfigError(['the keyrings could not be parsed']);
  }
  return {
    posture: CONVERSATION_FIXTURE_POSTURE,
    companyId,
    endpoint,
    scopeCeiling,
    credentialKeys: credentialKeys.ring,
    subjectKeys: subjectKeys.ring,
    provisioningFile: provisioningFile === '' ? null : provisioningFile,
    startRetryLimit: retryLimit,
  };
}

interface ParsedKeyring {
  readonly ring: VersionedKeyring;
  /** The decoded material, kept only to prove the two rings are independent. */
  readonly material: ReadonlyMap<string, Buffer>;
}

/**
 * Parse `v1=<43-character base64url>,v2=...`.
 *
 * The decoded material is what is kept. A malformed or repeated version, a padded secret and a
 * key that is not exactly 32 bytes are all refused by name; no value is echoed in the issue.
 */
function readKeyring(
  env: NodeJS.ProcessEnv,
  keysVariable: string,
  currentVariable: string,
  issues: string[],
): ParsedKeyring | null {
  const raw = env[keysVariable]?.trim() ?? '';
  if (raw === '') {
    issues.push(`${keysVariable} is required: it holds the configured key versions`);
    return null;
  }
  const entries: VersionedKeyEntry[] = [];
  const material = new Map<string, Buffer>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed === '') continue;
    const equals = trimmed.indexOf('=');
    if (equals <= 0) {
      issues.push(`${keysVariable} must be a list of <version>=<secret> entries`);
      return null;
    }
    const version = trimmed.slice(0, equals);
    const secret = decodeCredentialSecret(trimmed.slice(equals + 1));
    if (secret === null) {
      issues.push(
        `${keysVariable} version ${JSON.stringify(version)} must be unpadded base64url of exactly 32 bytes`,
      );
      return null;
    }
    const bytes = Buffer.from(secret);
    entries.push({ version, secret });
    material.set(version, bytes);
  }

  const current = env[currentVariable]?.trim() ?? '';
  if (current === '') {
    issues.push(`${currentVariable} is required: it names the key version new writes use`);
    return null;
  }
  try {
    return { ring: createVersionedKeyring(entries, current), material };
  } catch (error) {
    issues.push(`${keysVariable}: ${(error as Error).message}`);
    return null;
  }
}

function positiveInteger(
  raw: string | undefined,
  fallback: number,
  variable: string,
  min: number,
  max: number,
  issues: string[],
): number {
  const value = raw?.trim() ?? '';
  if (value === '') return fallback;
  if (!/^[0-9]+$/.test(value)) {
    issues.push(`${variable} must be a decimal integer`);
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    issues.push(`${variable} must be between ${min} and ${max}`);
    return fallback;
  }
  return parsed;
}
