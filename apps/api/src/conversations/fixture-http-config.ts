/**
 * The explicit fixture configuration of the one enabled Conversations HTTP surface.
 *
 * The application services are configured by the existing fixture loader, and the provider, proof,
 * attached-read and held-reply stages are the existing programmatic options. What the HTTP surface
 * itself needs is three further pieces that nothing else may supply, and this module is the only
 * place that reads them:
 *
 *  * the fixture provider's own ledger DSN, named explicitly and read from the variable the ledger
 *    module already owns, so the provider's state is a database of its own;
 *  * the handle key of the fixture provider, in its own domain, so a handle is derived from this
 *    material and from nothing the composition derives elsewhere;
 *  * the cursor key of the attached-case read, in its own domain, so a page cursor is unrelated to
 *    a handle, a credential or a subject.
 *
 * Each secret is unpadded base64url of exactly 32 bytes, decoded by the same utility the credential
 * parser uses, so a padded, truncated, re-encoded or extended value is refused instead of being
 * stretched into key material. There is no default for any of the three: an enabled surface without
 * them refuses to compose rather than starting with a generated or shared secret.
 *
 * The refusals name a variable and never quote a value, so a boot failure on this path is safe to
 * print. Nothing here starts a client, reads a row, mounts a route or opens a listener.
 */
import type { GuardFingerprintKey } from '@teekirol/guardrails';

import { decodeCredentialSecret } from './credential.js';
import { checkLoopbackDatabaseUrlFor } from './database-url.js';
import { FIXTURE_LEDGER_VARIABLE } from './fixture-issuance-ledger.js';

/** Every variable this module reads. Named once so a refusal can name the right one. */
export const CONVERSATIONS_HTTP_ENV = {
  ledgerDsn: FIXTURE_LEDGER_VARIABLE,
  handleKey: 'CONVERSATIONS_FIXTURE_HANDLE_KEY',
  cursorKey: 'CONVERSATIONS_CURSOR_KEY',
} as const;

/**
 * The key version recorded beside a handle this fixture derives.
 *
 * The material is a single configured value rather than a ring, so the version is a constant: a
 * handle stays interpretable across a restart without a second configured field that could drift
 * from it.
 */
export const CONVERSATIONS_HANDLE_KEY_VERSION = 'fixture-http-handle.v1';

/** The three pieces the enabled HTTP surface composes its fixture stages with. */
export interface ConversationsHttpFixtureConfig {
  /** Plain, literal-loopback PostgreSQL DSN naming the fixture ledger's own database. */
  readonly ledgerDsn: string;
  /** The database that DSN names, so a caller can prove it is not the application's. */
  readonly ledgerDatabase: string;
  /** Synthetic fixture key material for the provider handle, in its own domain. Never logged. */
  readonly handleKey: GuardFingerprintKey;
  /** The attached read's own 32 independent bytes. Never derived from anything a request carries. */
  readonly cursorKey: Uint8Array;
}

export class ConversationsHttpFixtureConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`the Conversations HTTP fixture configuration is invalid:\n- ${issues.join('\n- ')}`);
    this.name = 'ConversationsHttpFixtureConfigError';
    this.issues = [...issues];
  }
}

export function loadConversationsHttpFixtureConfig(
  env: NodeJS.ProcessEnv = process.env,
): ConversationsHttpFixtureConfig {
  const issues: string[] = [];

  const ledger = checkLoopbackDatabaseUrlFor(
    CONVERSATIONS_HTTP_ENV.ledgerDsn,
    env[CONVERSATIONS_HTTP_ENV.ledgerDsn] ?? '',
  );
  if (!ledger.ok) issues.push(ledger.issue);

  const handle = readFixtureKey(CONVERSATIONS_HTTP_ENV.handleKey, env, issues);
  const cursor = readFixtureKey(CONVERSATIONS_HTTP_ENV.cursorKey, env, issues);

  // Two domains, two values: a surface that derived a cursor from its handle key — or the operator
  // from one value twice — would let one piece of material be read as the other.
  if (handle !== null && cursor !== null) {
    if (Buffer.from(cursor).equals(Buffer.from(handle))) {
      issues.push(
        `${CONVERSATIONS_HTTP_ENV.cursorKey} must be independent of ${CONVERSATIONS_HTTP_ENV.handleKey}: a cursor key is its own domain, never the provider's handle material`,
      );
    }
  }

  if (issues.length > 0 || !ledger.ok || handle === null || cursor === null) {
    // The fallback is unreachable: every refusal above records an issue, so it only keeps the
    // declared narrowing honest.
    throw new ConversationsHttpFixtureConfigError(
      issues.length > 0 ? issues : ['the fixture HTTP configuration could not be parsed'],
    );
  }
  return {
    ledgerDsn: ledger.url,
    ledgerDatabase: ledger.database,
    handleKey: {
      keyVersion: CONVERSATIONS_HANDLE_KEY_VERSION,
      secret: Buffer.from(handle).toString('base64url'),
    },
    cursorKey: cursor,
  };
}

/**
 * Read one 32-byte fixture key.
 *
 * The value is decoded by the credential parser's own decoder, so the same canonical base64url the
 * bearer credential requires is required here. A key of one repeated byte is not material anyone
 * generated, so it is refused as well; nothing is stretched, truncated or re-encoded.
 */
function readFixtureKey(
  variable: string,
  env: NodeJS.ProcessEnv,
  issues: string[],
): Uint8Array | null {
  const raw = env[variable]?.trim() ?? '';
  if (raw === '') {
    issues.push(`${variable} is required: the enabled fixture has no default key material`);
    return null;
  }
  const decoded = decodeCredentialSecret(raw);
  if (decoded === null) {
    issues.push(`${variable} must be unpadded base64url of exactly 32 bytes`);
    return null;
  }
  if (new Set(decoded).size === 1) {
    issues.push(`${variable} must not be a single repeated byte`);
    return null;
  }
  return decoded;
}
