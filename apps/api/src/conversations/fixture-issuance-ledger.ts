/**
 * The provider-owned PostgreSQL ledger of the local Conversations fixture issuance connector.
 *
 * The fixture provider is the sole owner of realized issuance state, so the ledger is a database of
 * its own, reached only through this module, and it holds two append-only records:
 *
 * - `issuance_invocation` — one row per actual issue entry, committed before anything is validated.
 *   Its count is what an independent reviewer compares with the connector's calls. Its identity
 *   slots are server UUIDs; a slot the command could not supply as a canonical UUID is null
 *   metadata, so invocation counting never depends on an identifier being well formed.
 * - `issuance_acceptance` — the one realized acceptance per scoped `(tenant, issue key)`. The
 *   primary key is that pair, so no second realization can exist under one issue key *even if the
 *   caller presents a different verification identity*: uniqueness is a property of the key the
 *   provider was asked to issue under, not of the binding a caller claims for it.
 *
 * A key whose standing acceptance names another verification identity is a mismatched binding, and a
 * mismatch is a nonacceptance: it is never rewritten, never answered as this caller's acceptance, and
 * a read-only lookup of that exact binding finds nothing. A row holds only opaque server identifiers,
 * the issued deadline and the instant the provider accepted it. No challenge handle, proof, contact,
 * raw subject or request is stored, and nothing here returns one.
 *
 * Importing this module opens nothing. The connection is created on the first statement, so a
 * composition that never issues never connects, and no module-level code reads the environment.
 * The tables are not an application migration: `tests/acceptance/conversations/
 * fixture-issuance-ledger.sql` creates them in a database of their own.
 */
import { PrismaClient } from '@teekirol/db';

import { checkLoopbackDatabaseUrlFor } from './database-url.js';

/** The variable a separately supplied fixture ledger DSN is read from. */
export const FIXTURE_LEDGER_VARIABLE = 'CONVERSATIONS_FIXTURE_LEDGER_DSN';

/** The scoped key of one issuance: tenant, verification identity and immutable issue key. */
export interface FixtureAcceptanceScope {
  readonly companyId: string;
  readonly verificationId: string;
  readonly issueKey: string;
}

/** The one realized acceptance under a scoped issue key. */
export interface FixtureAcceptanceRecord extends FixtureAcceptanceScope {
  readonly expiresAt: Date;
  readonly acceptedAt: Date;
}

/**
 * The acceptance that stands under a key, or that this binding is not the accepted one.
 *
 * `realized` is the row this call wrote, `standing` is a row an earlier call wrote under the same
 * verification identity, and `mismatched` says the key is realized for a different identity: that is
 * a nonacceptance for this caller, and the standing row is left exactly as it is.
 */
export type FixtureAcceptanceRealization =
  | { readonly kind: 'realized'; readonly acceptance: FixtureAcceptanceRecord }
  | { readonly kind: 'standing'; readonly acceptance: FixtureAcceptanceRecord }
  | { readonly kind: 'mismatched' };

/** One actual issue entry. A slot is null only when the command supplied no canonical UUID there. */
export interface FixtureInvocationRecord {
  readonly invocationId: string;
  readonly companyId: string | null;
  readonly verificationId: string | null;
  readonly issueKey: string | null;
  readonly enteredAt: Date;
}

/**
 * What the connector may do to the provider's ledger.
 *
 * `appendInvocation` resolves once the entry row is durable, before any validation or delivery.
 * `realizeAcceptance` answers with the acceptance that stands for this binding, whether this call
 * created it or an earlier one did, and says so when the key is realized for another identity.
 * `readAcceptance` is a plain read of the exact binding: it writes no invocation and issues nothing.
 */
export interface FixtureIssuanceLedger {
  appendInvocation(record: FixtureInvocationRecord): Promise<void>;
  realizeAcceptance(record: FixtureAcceptanceRecord): Promise<FixtureAcceptanceRealization>;
  readAcceptance(scope: FixtureAcceptanceScope): Promise<FixtureAcceptanceRecord | null>;
  close(): Promise<void>;
}

export interface PostgresFixtureIssuanceLedgerOptions {
  /** Plain, literal-loopback PostgreSQL DSN naming the ledger's own database. */
  readonly dsn: string;
  /** The application database this ledger must not be, so the two stores stay separate. */
  readonly applicationDatabase: string;
}

interface AcceptanceRow {
  readonly company_id: string;
  readonly verification_id: string;
  readonly issue_key: string;
  readonly expires_at: Date | string;
  readonly accepted_at: Date | string;
}

/**
 * The PostgreSQL ledger of the fixture provider.
 *
 * The DSN is checked here, not at import: it must be a plain, named, literal-loopback URL whose
 * database is not the application's. A value that cannot satisfy that is refused before the
 * connection is made, and the DSN itself is never included in a refusal.
 *
 * Every statement below is raw SQL against this ledger's own tables. The application's models are
 * never used, so the client is a transport here and not a view of the application's schema.
 */
export function createPostgresFixtureIssuanceLedger(
  options: PostgresFixtureIssuanceLedgerOptions,
): FixtureIssuanceLedger {
  const checked = checkLoopbackDatabaseUrlFor(FIXTURE_LEDGER_VARIABLE, options.dsn);
  if (!checked.ok) throw new TypeError(checked.issue);
  const dsn = checked.url;
  const database = checked.database;

  const applicationDatabase = options.applicationDatabase.trim();
  if (applicationDatabase === '') {
    throw new TypeError('the application database is required: the fixture ledger has its own');
  }
  if (database === applicationDatabase) {
    throw new TypeError(`${FIXTURE_LEDGER_VARIABLE} must name a database other than the application's`);
  }

  let client: PrismaClient | null = null;
  function db(): PrismaClient {
    client ??= new PrismaClient({ datasourceUrl: dsn });
    return client;
  }

  /**
   * Read the exact binding: tenant, issue key and this verification identity.
   *
   * The key may well hold an acceptance for another identity; it is simply not this caller's, so
   * this read answers null rather than presenting a mismatched row as an acceptance.
   */
  async function readAcceptance(scope: FixtureAcceptanceScope): Promise<FixtureAcceptanceRecord | null> {
    const rows = await db().$queryRaw<AcceptanceRow[]>`
      SELECT company_id, verification_id, issue_key, expires_at, accepted_at
      FROM conversations_fixture.issuance_acceptance
      WHERE company_id = ${scope.companyId}::uuid
        AND issue_key = ${scope.issueKey}::uuid
        AND verification_id = ${scope.verificationId}::uuid
      LIMIT 1
    `;
    const row = rows[0];
    return row === undefined ? null : toAcceptance(row);
  }

  /** The one row that stands under a key, whatever identity it was realized for. */
  async function readUnderKey(
    scope: Pick<FixtureAcceptanceScope, 'companyId' | 'issueKey'>,
  ): Promise<FixtureAcceptanceRecord | null> {
    const rows = await db().$queryRaw<AcceptanceRow[]>`
      SELECT company_id, verification_id, issue_key, expires_at, accepted_at
      FROM conversations_fixture.issuance_acceptance
      WHERE company_id = ${scope.companyId}::uuid
        AND issue_key = ${scope.issueKey}::uuid
      LIMIT 1
    `;
    const row = rows[0];
    return row === undefined ? null : toAcceptance(row);
  }

  return {
    async appendInvocation(record: FixtureInvocationRecord): Promise<void> {
      await db().$executeRaw`
        INSERT INTO conversations_fixture.issuance_invocation
          (invocation_id, company_id, verification_id, issue_key, entered_at)
        VALUES (
          ${record.invocationId}::uuid,
          ${record.companyId}::uuid,
          ${record.verificationId}::uuid,
          ${record.issueKey}::uuid,
          ${record.enteredAt}
        )
      `;
    },

    async realizeAcceptance(record: FixtureAcceptanceRecord): Promise<FixtureAcceptanceRealization> {
      // The conflict target is the key alone: a second realization under one issue key is refused
      // even when the caller names another verification identity.
      const inserted = await db().$queryRaw<AcceptanceRow[]>`
        INSERT INTO conversations_fixture.issuance_acceptance
          (company_id, verification_id, issue_key, expires_at, accepted_at)
        VALUES (
          ${record.companyId}::uuid,
          ${record.verificationId}::uuid,
          ${record.issueKey}::uuid,
          ${record.expiresAt},
          ${record.acceptedAt}
        )
        ON CONFLICT (company_id, issue_key) DO NOTHING
        RETURNING company_id, verification_id, issue_key, expires_at, accepted_at
      `;
      const realized = inserted[0];
      if (realized !== undefined) return { kind: 'realized', acceptance: toAcceptance(realized) };

      // The key already holds an acceptance. This call created none; whether it may answer with that
      // row is decided by the binding, and a different identity is a mismatch rather than a rewrite.
      const standing = await readUnderKey(record);
      if (standing === null) {
        throw new Error('the fixture ledger holds neither a new nor an existing acceptance for this key');
      }
      return standing.verificationId === record.verificationId
        ? { kind: 'standing', acceptance: standing }
        : { kind: 'mismatched' };
    },

    readAcceptance,

    async close(): Promise<void> {
      const open = client;
      client = null;
      if (open !== null) await open.$disconnect();
    },
  };
}

function toAcceptance(row: AcceptanceRow): FixtureAcceptanceRecord {
  return {
    companyId: row.company_id,
    verificationId: row.verification_id,
    issueKey: row.issue_key,
    expiresAt: toDate(row.expires_at),
    acceptedAt: toDate(row.accepted_at),
  };
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}
