import { readFileSync, statSync } from 'node:fs';

import { Prisma, type ConversationScope } from '@teekirol/db';

import { CONVERSATION_FIXTURE_POSTURE, type ConversationFixturePosture } from './config.js';
import { decodeCredentialSecret } from './credential.js';
import { isCanonicalUuid } from './identifiers.js';
import { compareCredentialDigest, credentialDigest, type VersionedKeyring } from './keyring.js';
import type {
  ConversationProvisioningStore,
  ConversationProvisioningTransaction,
  StoredProvisionedKid,
} from './ports.js';
import { parseWireScopeList, toPrismaScope, toWireScopes, type ConversationWireScope } from './scopes.js';

/**
 * Offline, fixture-only provisioning of the Conversations credentials.
 *
 * This is the trusted local process the spec assumes, and it is deliberately not an endpoint: it
 * reads one explicit protected file, writes the principal and its kids, and returns the inputs the
 * authenticator needs. Nothing here is mounted, nothing is reachable over HTTP, and no runtime
 * service can provision itself. The executable entry that calls it is `provision.ts`, which also
 * proves the deployment posture — loopback PostgreSQL, the configured company and endpoint, the
 * protected manifest, and no network override.
 *
 * What it stores is a keyed digest and the version that produced it. The bearer secret and the
 * subject are never persisted, never returned and never echoed in an error. The posture is
 * explicit (`local_fixture`) and anything else is refused. The manifest can never widen anything:
 * its ceiling must stay inside the deployment's own ceiling, every kid grant must stay inside the
 * principal's ceiling, an existing principal's declared ceiling must *equal* the stored one, and
 * an existing kid's grant must equal the stored grant.
 *
 * Provisioning is declarative for rows that do not exist and immutable for rows that do: a
 * repeated run with the same file is a no-op, and a run that would move a principal, change a
 * kid's binding, replace a kid's secret or change an existing kid's grant is refused instead. A
 * narrower grant or a later rotation is a new kid, which is what the schema's uniqueness and the
 * receipt's admitting kid already assume.
 *
 * Two things an existing kid *may* still gain, because the spec's overlapping rotation needs them
 * and neither widens authority: an explicit expiry it does not have yet, and a strictly earlier
 * one than it holds. Both are written by one guarded statement (see `tightenKidExpiry`), so the
 * row's current state authorizes the change as well. Extending or removing an expiry is refused,
 * and a revoked kid is refused outright: ordinary provisioning never re-authorizes a kid whose
 * revocation has taken effect.
 *
 * Only the principal and its kids are touched. Owners, subject aliases, sessions, addresses and
 * conversations are the start service's rows, so a provisioning run cannot rewrite an existing
 * conversation's ownership, session or address reference.
 */

const MAX_PROVISIONING_FILE_BYTES = 64 * 1024;
const DOCUMENT_FIELDS = [
  'posture',
  'principalId',
  'companyId',
  'endpoint',
  'scopeCeiling',
  'kids',
] as const;
const KID_FIELDS = ['kid', 'secret', 'scopes', 'expiresAt'] as const;
const ENDPOINT_PATTERN = /^[A-Za-z0-9_.:-]{1,120}$/;

export interface FixtureKidSpec {
  readonly kid: string;
  readonly secret: string;
  readonly scopes: readonly ConversationScope[];
  readonly expiresAt: Date | null;
}

export interface FixtureProvisioningDocument {
  readonly posture: ConversationFixturePosture;
  readonly principalId: string;
  readonly companyId: string;
  readonly endpoint: string;
  readonly scopeCeiling: readonly ConversationScope[];
  readonly kids: readonly FixtureKidSpec[];
}

export interface ProvisionedKidTarget {
  readonly kidId: string;
  readonly scopes: readonly ConversationWireScope[];
  readonly digestKeyVersion: string;
  readonly expiresAt: string | null;
}

/** What the authenticator needs to know about what was provisioned. */
export interface ProvisioningTarget {
  readonly principalId: string;
  readonly companyId: string;
  readonly endpoint: string;
  readonly scopeCeiling: readonly ConversationWireScope[];
  readonly kids: readonly ProvisionedKidTarget[];
}

export type ProvisioningFailureReason =
  | 'posture_not_local_fixture'
  | 'unreadable_file'
  | 'invalid_document'
  | 'company_mismatch'
  | 'endpoint_mismatch'
  | 'principal_binding_mismatch'
  | 'principal_ceiling_mismatch'
  | 'principal_retired'
  | 'kid_binding_mismatch'
  | 'kid_secret_mismatch'
  | 'kid_grant_mismatch'
  | 'kid_revoked'
  | 'kid_expiry_widened'
  | 'scope_beyond_ceiling'
  | 'concurrent_provisioning';

export type ConversationProvisioningOutcome =
  | { readonly ok: true; readonly kind: 'provisioned'; readonly target: ProvisioningTarget }
  | {
      readonly ok: false;
      readonly kind: 'refused';
      readonly reason: ProvisioningFailureReason;
      readonly issues: readonly string[];
    };

export interface ProvisionConversationAccessOptions {
  readonly store: ConversationProvisioningStore;
  readonly credentialKeys: VersionedKeyring;
  readonly document: FixtureProvisioningDocument;
  /** The company and endpoint this composition actually runs as. */
  readonly companyId: string;
  readonly endpoint: string;
  /**
   * The deployment's own ceiling, when the caller has one.
   *
   * It is a boundary, not a default: the manifest's ceiling and every kid grant must stay inside
   * it, and there is no argument that widens it. Left out, the manifest's own ceiling is the only
   * boundary, which is what a deployment that reads its ceiling from the manifest alone has.
   */
  readonly scopeCeiling?: readonly ConversationScope[];
  readonly now?: Date;
}

export type ProvisioningFileResult =
  | { readonly ok: true; readonly document: FixtureProvisioningDocument }
  | {
      readonly ok: false;
      readonly reason: 'unreadable_file' | 'invalid_document';
      readonly issues: readonly string[];
    };

/**
 * How one protected manifest is read.
 *
 * `allowExpiredKids` is the read-only compatibility mode of the enabled boot and nothing else. A
 * manifest that still names a kid of an earlier overlap rotation — one whose expiry has since
 * passed while later kids carry the work — describes a deployment that is legitimately running, and
 * refusing the file would refuse that deployment at every restart. The boot therefore reads such a
 * manifest as the document it is, and the *live* authentication it performs afterwards decides which
 * of those kids are usable: a persisted kid's own expiry stays authoritative, so an expired kid
 * authenticates nothing.
 *
 * Provisioning never reads in this mode. A write path keeps the strict parse, where an expiry that
 * has already passed is a malformed input rather than a rotation that completed.
 */
export interface ProvisioningFileReadOptions {
  readonly allowExpiredKids?: boolean;
}

/**
 * Read the fixture provisioning document.
 *
 * The file holds raw bearer secrets for the offline provisioner only, so it is required to be a
 * regular file of bounded size with no group or world permission, and every validation message
 * names a field rather than a value.
 */
export function readFixtureProvisioningFile(
  path: string,
  now: Date = new Date(),
  options: ProvisioningFileReadOptions = {},
): ProvisioningFileResult {
  let declaredSize: number;
  let mode: number;
  try {
    const stats = statSync(path);
    if (!stats.isFile()) {
      return { ok: false, reason: 'unreadable_file', issues: ['the provisioning path is not a file'] };
    }
    declaredSize = stats.size;
    mode = stats.mode & 0o777;
  } catch {
    return { ok: false, reason: 'unreadable_file', issues: ['the provisioning file cannot be read'] };
  }
  if (declaredSize > MAX_PROVISIONING_FILE_BYTES) {
    return { ok: false, reason: 'invalid_document', issues: ['the provisioning file is too large'] };
  }
  if ((mode & 0o077) !== 0) {
    return {
      ok: false,
      reason: 'invalid_document',
      issues: ['the provisioning file must not be readable by group or other (mode 0600)'],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { ok: false, reason: 'invalid_document', issues: ['the provisioning file is not JSON'] };
  }
  return parseProvisioningDocument(parsed, now, options);
}

function parseProvisioningDocument(
  value: unknown,
  now: Date,
  options: ProvisioningFileReadOptions,
): ProvisioningFileResult {
  const allowExpiredKids = options.allowExpiredKids === true;
  const issues: string[] = [];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, reason: 'invalid_document', issues: ['the document must be a JSON object'] };
  }
  const document = value as Record<string, unknown>;
  for (const key of Object.keys(document)) {
    if (!(DOCUMENT_FIELDS as readonly string[]).includes(key)) {
      issues.push(`unknown field ${JSON.stringify(key)}`);
    }
  }

  const posture = readString(document, 'posture', issues);
  if (posture !== null && posture !== CONVERSATION_FIXTURE_POSTURE) {
    issues.push(`posture must be ${JSON.stringify(CONVERSATION_FIXTURE_POSTURE)}`);
  }
  const principalId = readString(document, 'principalId', issues);
  if (principalId !== null && !isCanonicalUuid(principalId)) {
    issues.push('principalId must be a canonical lowercase UUID');
  }
  const companyId = readString(document, 'companyId', issues);
  if (companyId !== null && !isCanonicalUuid(companyId)) {
    issues.push('companyId must be a canonical lowercase UUID');
  }
  const endpoint = readString(document, 'endpoint', issues);
  if (endpoint !== null && !ENDPOINT_PATTERN.test(endpoint)) {
    issues.push('endpoint must be 1-120 characters of [A-Za-z0-9_.:-]');
  }
  const scopeCeiling = readScopes(document, 'scopeCeiling', issues);
  if (scopeCeiling !== null && scopeCeiling.length === 0) {
    issues.push('scopeCeiling must name at least one scope');
  }

  const kids: FixtureKidSpec[] = [];
  const rawKids = document.kids;
  if (!Array.isArray(rawKids) || rawKids.length === 0) {
    issues.push('kids must be a non-empty array');
  } else {
    for (const [index, rawKid] of rawKids.entries()) {
      const spec = parseKid(rawKid, index, now, allowExpiredKids, issues);
      if (spec !== null) kids.push(spec);
    }
  }
  if (scopeCeiling !== null) {
    for (const [index, kid] of kids.entries()) {
      if (kid.scopes.some((scope) => !scopeCeiling.includes(scope))) {
        issues.push(`kids[${index}].scopes must stay within the document's scopeCeiling`);
      }
    }
  }

  if (issues.length > 0) return { ok: false, reason: 'invalid_document', issues };
  return {
    ok: true,
    document: {
      posture: posture as ConversationFixturePosture,
      principalId: principalId as string,
      companyId: companyId as string,
      endpoint: endpoint as string,
      scopeCeiling: scopeCeiling as ConversationScope[],
      kids,
    },
  };
}

function parseKid(
  value: unknown,
  index: number,
  now: Date,
  allowExpired: boolean,
  issues: string[],
): FixtureKidSpec | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    issues.push(`kids[${index}] must be a JSON object`);
    return null;
  }
  const kid = value as Record<string, unknown>;
  for (const key of Object.keys(kid)) {
    if (!(KID_FIELDS as readonly string[]).includes(key)) {
      issues.push(`kids[${index}] has unknown field ${JSON.stringify(key)}`);
    }
  }

  let valid = true;
  const kidId = readString(kid, 'kid', issues, `kids[${index}].`);
  if (kidId !== null && !isCanonicalUuid(kidId)) {
    issues.push(`kids[${index}].kid must be a canonical lowercase UUID`);
    valid = false;
  }
  const secret = readString(kid, 'secret', issues, `kids[${index}].`);
  if (secret !== null && decodeCredentialSecret(secret) === null) {
    issues.push(`kids[${index}].secret must be unpadded base64url of exactly 32 bytes`);
    valid = false;
  }
  const scopes = readScopes(kid, 'scopes', issues, `kids[${index}].`);
  if (scopes !== null && scopes.length === 0) {
    issues.push(`kids[${index}].scopes must name at least one scope`);
    valid = false;
  }
  const expiresAt = readExpiry(kid, 'expiresAt', `kids[${index}].expiresAt`, now, allowExpired, issues);
  if (!valid || kidId === null || secret === null || scopes === null) return null;
  return { kid: kidId, secret, scopes, expiresAt };
}

function readString(
  document: Record<string, unknown>,
  field: string,
  issues: string[],
  prefix = '',
): string | null {
  const value = document[field];
  if (typeof value !== 'string' || value.trim() === '') {
    issues.push(`${prefix}${field} must be a non-empty string`);
    return null;
  }
  return value.trim();
}

function readScopes(
  document: Record<string, unknown>,
  field: string,
  issues: string[],
  prefix = '',
): ConversationScope[] | null {
  const value = document[field];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    issues.push(`${prefix}${field} must be an array of wire scopes`);
    return null;
  }
  try {
    const list = parseWireScopeList(value.join(','));
    const scopes: ConversationScope[] = [];
    for (const wire of list) {
      const stored = toPrismaScope(wire);
      if (stored !== null && !scopes.includes(stored)) scopes.push(stored);
    }
    return scopes;
  } catch {
    issues.push(`${prefix}${field} must name known conversations:* scopes`);
    return null;
  }
}

function readExpiry(
  document: Record<string, unknown>,
  field: string,
  name: string,
  now: Date,
  allowExpired: boolean,
  issues: string[],
): Date | null {
  const value = document[field];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    issues.push(`${name} must be null or an RFC 3339 timestamp`);
    return null;
  }
  const parsed = new Date(value);
  // An expiry that has already passed is a rotation that completed, not a document this read can
  // judge: the read-only boot honours it and leaves the liveness decision to authentication, while
  // every write path keeps refusing it here.
  if (!allowExpired && parsed.getTime() <= now.getTime()) {
    issues.push(`${name} must be in the future`);
    return null;
  }
  return parsed;
}

/**
 * Provision the principal and kids described by the document.
 *
 * The whole set commits or nothing does: a refusal raised after the principal was inserted
 * throws out of the transaction, so a partial fixture can never be left behind.
 */
export async function provisionConversationAccess(
  options: ProvisionConversationAccessOptions,
): Promise<ConversationProvisioningOutcome> {
  const { document } = options;
  const now = options.now ?? new Date();

  if (document.posture !== CONVERSATION_FIXTURE_POSTURE) {
    return refused('posture_not_local_fixture', [
      'the document posture must be local_fixture: there is no non-fixture provisioning path',
    ]);
  }
  if (document.companyId !== options.companyId) {
    return refused('company_mismatch', [
      'the document company does not match the company this composition serves',
    ]);
  }
  if (document.endpoint !== options.endpoint) {
    return refused('endpoint_mismatch', [
      'the document endpoint does not match the configured endpoint of this composition',
    ]);
  }
  if (options.scopeCeiling !== undefined && !isSubset(document.scopeCeiling, options.scopeCeiling)) {
    return refused('scope_beyond_ceiling', [
      'the document scopeCeiling must stay within the scope ceiling this deployment serves',
    ]);
  }

  try {
    const target = await options.store.provision(async (tx) => {
      const existing = await tx.lockPrincipal(document.principalId);
      // The ceiling every kid of this run is measured against: the stored declaration for a
      // principal that exists, the manifest's own for one that does not.
      let ceiling: readonly ConversationScope[] = document.scopeCeiling;
      if (existing === null) {
        await tx.insertPrincipal({
          principalId: document.principalId,
          companyId: document.companyId,
          endpoint: document.endpoint,
          scopeCeiling: document.scopeCeiling,
          createdAt: now,
        });
      } else {
        if (existing.companyId !== document.companyId || existing.endpoint !== document.endpoint) {
          throw new ProvisioningRefusal('principal_binding_mismatch', [
            'the principal already exists for another company or endpoint',
          ]);
        }
        if (existing.retiredAt !== null) {
          throw new ProvisioningRefusal('principal_retired', [
            'the principal is retired: a retired principal is never re-authorized',
          ]);
        }
        // A different declaration is a different principal. Neither widening nor narrowing an
        // existing ceiling is expressible here: both are a new principal, never an edit.
        if (!isSameScopeSet(existing.scopeCeiling, document.scopeCeiling)) {
          throw new ProvisioningRefusal('principal_ceiling_mismatch', [
            'the document scopeCeiling does not match the ceiling the principal already declares',
          ]);
        }
        ceiling = existing.scopeCeiling;
      }

      const kids: ProvisionedKidTarget[] = [];
      for (const [index, spec] of document.kids.entries()) {
        if (!isSubset(spec.scopes, ceiling)) {
          throw new ProvisioningRefusal('scope_beyond_ceiling', [
            `kids[${index}].scopes must stay within the principal's scope ceiling`,
          ]);
        }
        const secret = decodeCredentialSecret(spec.secret);
        if (secret === null) {
          throw new ProvisioningRefusal('invalid_document', [`kids[${index}].secret is not decodable`]);
        }
        const stored = await tx.readKid(spec.kid);
        if (stored === null) {
          const digest = credentialDigest(options.credentialKeys, secret);
          await tx.insertKid({
            kidId: spec.kid,
            companyId: document.companyId,
            principalId: document.principalId,
            endpoint: document.endpoint,
            keyDigest: digest.digestHex,
            digestKeyVersion: digest.keyVersion,
            scopes: spec.scopes,
            createdAt: now,
            expiresAt: spec.expiresAt,
          });
          kids.push({
            kidId: spec.kid,
            scopes: toWireScopes(spec.scopes),
            digestKeyVersion: digest.keyVersion,
            expiresAt: spec.expiresAt === null ? null : spec.expiresAt.toISOString(),
          });
          continue;
        }

        if (
          stored.companyId !== document.companyId ||
          stored.principalId !== document.principalId ||
          stored.endpoint !== document.endpoint
        ) {
          throw new ProvisioningRefusal('kid_binding_mismatch', [
            `kids[${index}] is already bound to another principal, company or endpoint`,
          ]);
        }
        // Revocation is final, and ordinary provisioning is never the path that lifts it. This is
        // decided before the digest so a revoked kid is refused whatever the manifest carries.
        if (stored.revokedAt !== null) {
          throw new ProvisioningRefusal('kid_revoked', [
            `kids[${index}] is revoked: provisioning never re-authorizes a revoked kid`,
          ]);
        }
        // The digest is compared in constant time under the version that wrote it. A row whose
        // material this process no longer holds cannot verify anything, and the run is refused
        // rather than re-digested under today's key.
        if (!verifiesUnderStoredVersion(options.credentialKeys, secret, stored)) {
          throw new ProvisioningRefusal('kid_secret_mismatch', [
            `kids[${index}] does not verify against the stored digest under its key version: rotate by provisioning a new kid`,
          ]);
        }
        if (!isSameScopeSet(stored.scopes, spec.scopes)) {
          throw new ProvisioningRefusal('kid_grant_mismatch', [
            `kids[${index}] already exists with a different grant: narrow it by provisioning a new kid`,
          ]);
        }
        const expiresAt = await applyExpiry(tx, index, stored, spec.expiresAt);
        kids.push({
          kidId: stored.kidId,
          scopes: toWireScopes(stored.scopes),
          digestKeyVersion: stored.digestKeyVersion,
          expiresAt: expiresAt === null ? null : expiresAt.toISOString(),
        });
      }

      return {
        principalId: document.principalId,
        companyId: document.companyId,
        endpoint: document.endpoint,
        scopeCeiling: toWireScopes(document.scopeCeiling),
        kids,
      } satisfies ProvisioningTarget;
    });
    return { ok: true, kind: 'provisioned', target };
  } catch (error) {
    if (error instanceof ProvisioningRefusal) return error.outcome;
    // A unique or serialization conflict is another provisioning run on the same rows, not a
    // claim about this manifest: it is answered as a bounded, typed refusal with no driver text
    // and no identifier, and re-running the same manifest settles it.
    if (isProvisioningConflict(error)) {
      return refused('concurrent_provisioning', [
        'another provisioning run holds this principal or kid: re-run the same manifest',
      ]);
    }
    throw error;
  }
}

/**
 * The expiry this run leaves on an existing kid, or a refusal.
 *
 * An existing kid may gain an expiry it does not have, and a held expiry may only move earlier.
 * Both are written, not assumed: the statement only matches a row that is still unrevoked and
 * still holds no expiry or a later one, so a concurrent revocation or an already-tightened row
 * leaves nothing to change and the run is refused rather than reporting authority it does not
 * have.
 */
async function applyExpiry(
  tx: ConversationProvisioningTransaction,
  index: number,
  stored: StoredProvisionedKid,
  wanted: Date | null,
): Promise<Date | null> {
  if (wanted === null) {
    if (stored.expiresAt !== null) {
      throw new ProvisioningRefusal('kid_expiry_widened', [
        `kids[${index}] already carries an expiry: an expiry is never removed`,
      ]);
    }
    return null;
  }
  if (stored.expiresAt !== null && wanted.getTime() === stored.expiresAt.getTime()) {
    return stored.expiresAt;
  }
  if (stored.expiresAt !== null && wanted.getTime() > stored.expiresAt.getTime()) {
    throw new ProvisioningRefusal('kid_expiry_widened', [
      `kids[${index}] already expires earlier: an expiry is never extended`,
    ]);
  }
  if (wanted.getTime() <= stored.createdAt.getTime()) {
    throw new ProvisioningRefusal('invalid_document', [
      `kids[${index}].expiresAt must be after the kid was created`,
    ]);
  }
  const changed = await tx.tightenKidExpiry({
    companyId: stored.companyId,
    principalId: stored.principalId,
    kidId: stored.kidId,
    expiresAt: wanted,
  });
  if (changed !== 1) {
    throw new ProvisioningRefusal('kid_expiry_widened', [
      `kids[${index}] could not take an expiry under its current row: it was revoked or changed concurrently`,
    ]);
  }
  return wanted;
}

/**
 * True when a presented secret matches the stored digest under the version that wrote it.
 *
 * The comparison is the constant-time one from the keyring: a stored version this process no
 * longer holds, a non-canonical stored digest and a wrong secret all answer the same `false`, so a
 * refusal cannot be used to tell them apart.
 */
function verifiesUnderStoredVersion(
  keys: VersionedKeyring,
  secret: Uint8Array,
  stored: StoredProvisionedKid,
): boolean {
  return compareCredentialDigest(keys, secret, {
    digestHex: stored.keyDigest,
    keyVersion: stored.digestKeyVersion,
  });
}

/** Every member of `wanted` is in `boundary`; equality is allowed, widening is not. */
function isSubset(
  wanted: readonly ConversationScope[],
  boundary: readonly ConversationScope[],
): boolean {
  return wanted.every((scope) => boundary.includes(scope));
}

/** The same scope set, in any order: a declaration is a set, not a sequence. */
function isSameScopeSet(
  left: readonly ConversationScope[],
  right: readonly ConversationScope[],
): boolean {
  return left.length === right.length && isSubset(left, right) && isSubset(right, left);
}

/**
 * A conflict two provisioning runs can cause, and nothing else.
 *
 * These are the only failures re-answered as `concurrent_provisioning`: a unique collision on the
 * principal or kid rows, or PostgreSQL choosing one of the two transactions. A missing company or
 * principal is a foreign-key failure and stays a real error, because no second run would fix it.
 */
function isProvisioningConflict(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002' || error.code === 'P2034') return true;
    if (error.code === 'P2010') {
      const raw = (error.meta as { code?: string } | null | undefined)?.code;
      return raw === '40001' || raw === '40P01' || raw === '23505';
    }
    return false;
  }
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return code === '40001' || code === '40P01' || code === '23505';
}

function refused(
  reason: ProvisioningFailureReason,
  issues: readonly string[],
): ConversationProvisioningOutcome {
  return { ok: false, kind: 'refused', reason, issues };
}

class ProvisioningRefusal extends Error {
  readonly outcome: ConversationProvisioningOutcome;

  constructor(reason: ProvisioningFailureReason, issues: readonly string[]) {
    super(issues.join('; '));
    this.name = 'ProvisioningRefusal';
    this.outcome = refused(reason, issues);
  }
}
