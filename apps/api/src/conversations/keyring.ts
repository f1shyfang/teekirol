import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The two keyed domains of the Conversations surface, versioned by key material.
 *
 * Credential digests and subject aliases use separate keyrings with distinct secrets and
 * distinct domain prefixes, so a digest of one can never be read as a digest of the other even
 * if an operator mislabels a value. Keys rotate by version: a kid row keeps the version that
 * produced its digest, and a subject alias keeps the version that produced its HMAC, so a
 * request can always be evaluated against the material that was in force when it was written
 * and nothing is rehashed in place.
 *
 * The raw secret and the raw subject never leave this module: only the keyed digest and the
 * versioned HMAC are returned.
 */

/** The number of retained key versions one ring may hold; also the alias-lookup bound. */
export const MAX_KEY_VERSIONS = 4;

const KEY_VERSION_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const DIGEST_HEX = /^[a-f0-9]{64}$/;
const SECRET_BYTES = 32;

const DOMAIN_SEPARATOR = '\u0000';
const UNIT_SEPARATOR = '\u001f';
const CREDENTIAL_DIGEST_DOMAIN = 'teekirol.conversations.credential-digest.v1';
const CREDENTIAL_DUMMY_DOMAIN = 'teekirol.conversations.credential-digest-dummy.v1';
const SUBJECT_ALIAS_DOMAIN = 'teekirol.conversations.subject-alias.v1';

export interface VersionedKeyEntry {
  readonly version: string;
  readonly secret: Uint8Array;
}

export interface VersionedKeyring {
  /** The version new writes use. */
  readonly current: string;
  /** Eligible versions, current first, then retained versions in configuration order. */
  readonly versions: readonly string[];
  /** The 32-byte digest an absent kid is compared against, so the compare always happens. */
  readonly dummyDigest: Buffer;
}

const MATERIAL = new WeakMap<VersionedKeyring, ReadonlyMap<string, Buffer>>();

/** Build a ring from explicit versions, or refuse: a weak or ambiguous ring is not a keyring. */
export function createVersionedKeyring(
  entries: readonly VersionedKeyEntry[],
  current: string,
): VersionedKeyring {
  if (entries.length === 0) throw new TypeError('a keyring needs at least one version');
  if (entries.length > MAX_KEY_VERSIONS) {
    throw new TypeError(`a keyring may hold at most ${MAX_KEY_VERSIONS} versions`);
  }
  if (!KEY_VERSION_PATTERN.test(current)) throw new TypeError('the current key version is invalid');

  const material = new Map<string, Buffer>();
  let currentSecret: Buffer | null = null;
  for (const entry of entries) {
    if (!KEY_VERSION_PATTERN.test(entry.version)) {
      throw new TypeError('a key version must be a short lowercase token');
    }
    if (material.has(entry.version)) throw new TypeError('a key version is declared twice');
    if (entry.secret.length !== SECRET_BYTES) {
      throw new TypeError('every key must be exactly 32 bytes');
    }
    for (const existing of material.values()) {
      if (timingSafeEqual(existing, Buffer.from(entry.secret))) {
        throw new TypeError('two key versions share secret material');
      }
    }
    const secret = Buffer.from(entry.secret);
    material.set(entry.version, secret);
    if (entry.version === current) currentSecret = secret;
  }
  if (currentSecret === null) {
    throw new TypeError('the current key version is not in the keyring');
  }

  const versions = [current, ...entries.map((entry) => entry.version).filter((v) => v !== current)];
  const ring: VersionedKeyring = {
    current,
    versions,
    dummyDigest: createHmac('sha256', currentSecret).update(CREDENTIAL_DUMMY_DOMAIN, 'utf8').digest(),
  };
  MATERIAL.set(ring, material);
  return ring;
}

/** The secret material of one version, or `null` when this release no longer holds it. */
function keyFor(ring: VersionedKeyring, version: string): Buffer | null {
  return MATERIAL.get(ring)?.get(version) ?? null;
}

/**
 * The secret material of one version, for the independence checks of a programmatic key.
 *
 * It is the same read `keyFor` makes internally; it is exported because a composition must be able to
 * refuse a new key that repeats one of these, without a second copy of the ring's material escaping.
 */
export function keyringSecret(ring: VersionedKeyring, version: string): Buffer | null {
  return keyFor(ring, version);
}

/** The keyed digest stored on a kid row, in its version. */
export function credentialDigest(
  ring: VersionedKeyring,
  secret: Uint8Array,
  version: string = ring.current,
): { readonly keyVersion: string; readonly digestHex: string } {
  const key = keyFor(ring, version);
  if (key === null) throw new TypeError('the credential key version is not in the keyring');
  const digest = createHmac('sha256', key)
    .update(CREDENTIAL_DIGEST_DOMAIN, 'utf8')
    .update(DOMAIN_SEPARATOR, 'utf8')
    .update(Buffer.from(secret))
    .digest('hex');
  return { keyVersion: version, digestHex: digest };
}

export interface StoredCredentialDigest {
  readonly digestHex: string;
  readonly keyVersion: string;
}

/**
 * Compare a presented secret with the digest stored for its kid, in constant time.
 *
 * The comparison is over the decoded 32-byte HMAC, not over the hex text, and it always happens
 * exactly once: an absent kid, a digest written under material this process no longer holds, or
 * a malformed stored value all compare against the ring's dummy digest. That is what keeps an
 * unknown kid indistinguishable from a wrong secret, and it is why the caller must run this
 * before any scope or expiry short-circuit.
 *
 * A stored digest that is not exactly 64 lowercase hex characters is refused whatever the
 * comparison returns: the dummy comparison is performed for its cost and then the answer is
 * `false`, so a stored value whose *bytes* would decode to the presented secret (an upper-case or
 * otherwise non-canonical spelling) still cannot authenticate. Nothing here puts the secret, the
 * stored digest or the key material into an error.
 */
export function compareCredentialDigest(
  ring: VersionedKeyring,
  secret: Uint8Array,
  stored: StoredCredentialDigest | null,
): boolean {
  const storedKey = stored === null ? null : keyFor(ring, stored.keyVersion);
  const key = storedKey ?? keyFor(ring, ring.current);
  if (key === null) return false;
  const candidate = createHmac('sha256', key)
    .update(CREDENTIAL_DIGEST_DOMAIN, 'utf8')
    .update(DOMAIN_SEPARATOR, 'utf8')
    .update(Buffer.from(secret))
    .digest();
  // Exactly one comparison against exactly one expected value. Only a canonical digest under a
  // version this process holds is usable; every other stored value compares against the dummy.
  let expected = ring.dummyDigest;
  let usable = false;
  if (stored !== null && storedKey !== null && DIGEST_HEX.test(stored.digestHex)) {
    expected = Buffer.from(stored.digestHex, 'hex');
    usable = true;
  }
  const equal = timingSafeEqual(candidate, expected);
  return usable && equal;
}

/** The authenticated tuple a subject binding is scoped to. */
export interface SubjectScopeTuple {
  readonly companyId: string;
  readonly principalId: string;
  readonly endpoint: string;
}

export interface SubjectBinding {
  readonly keyVersion: string;
  /** Lowercase hex HMAC of the subject within the tuple. The subject itself is not carried. */
  readonly subjectHmac: string;
  readonly current: boolean;
}

/** One versioned HMAC of a subject within its exact principal/company/endpoint tuple. */
export function subjectHmac(
  ring: VersionedKeyring,
  subject: string,
  scope: SubjectScopeTuple,
  version: string = ring.current,
): SubjectBinding {
  const key = keyFor(ring, version);
  if (key === null) throw new TypeError('the subject key version is not in the keyring');
  const message = [scope.companyId, scope.principalId, scope.endpoint, subject].join(UNIT_SEPARATOR);
  const hmac = createHmac('sha256', key)
    .update(SUBJECT_ALIAS_DOMAIN, 'utf8')
    .update(DOMAIN_SEPARATOR, 'utf8')
    .update(message, 'utf8')
    .digest('hex');
  return { keyVersion: version, subjectHmac: hmac, current: version === ring.current };
}

/**
 * The bounded set of bindings to look a subject up by: the current version first, then every
 * retained version. Resolving through a retained version finds the owner created before a
 * rotation, which is what stops a rotation from duplicating a durable owner.
 */
export function subjectBindings(
  ring: VersionedKeyring,
  subject: string,
  scope: SubjectScopeTuple,
): SubjectBinding[] {
  return ring.versions.map((version) => subjectHmac(ring, subject, scope, version));
}
