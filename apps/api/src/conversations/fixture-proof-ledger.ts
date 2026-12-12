/**
 * The provider-owned PostgreSQL ledger of the local Conversations fixture proof check.
 *
 * The fixture provider owns realized issuance state and realized proof verdicts, and it keeps both in
 * the same database of its own — the one its issuance ledger already named — reached only through
 * this module. This ledger owns two more append-only records in that database's own schema:
 *
 * - `proof_check_invocation` — one row per actual check entry, committed before the connector
 *   deduplicates or evaluates anything. Its count is what an independent reviewer compares with the
 *   connector's check calls, so it never depends on the outcome, on a duplicate observation or on a
 *   read-only result lookup. Its identity slots are server UUIDs; a slot the command could not supply
 *   as a canonical UUID is null metadata.
 * - `proof_check_result` — the one realized check verdict per correlation. The primary key is the
 *   correlation itself, because that value is the server's own identity of one counted reservation: a
 *   duplicate observation under it can never realize a second check, and it cannot realize one in
 *   another scope either. The scope columns say what the verdict was realized for; a distinct
 *   correlation is its own attempt and is counted separately.
 *
 * A row holds only opaque server identifiers, the typed verdict and the instant the provider realized
 * it. No answer, hash of an answer, challenge handle, contact, raw subject, credential or request is
 * stored, and nothing here returns one.
 *
 * Importing this module opens nothing. The connection is created on the first statement, so a
 * composition that never checks never connects, and no module-level code reads the environment. The
 * tables are not an application migration: `tests/acceptance/conversations/fixture-issuance-ledger.sql`
 * adds them, additively, to the fixture provider's database.
 */
import { PrismaClient } from '@teekirol/db';

import { checkLoopbackDatabaseUrlFor } from './database-url.js';
import { FIXTURE_LEDGER_VARIABLE } from './fixture-issuance-ledger.js';

/**
 * The variable the fixture provider's database is read from.
 *
 * It is the same variable the issuance ledger names, because this is the same provider database: the
 * proof records and the issuance records are the provider's own, kept in one store that is separate
 * from the application's rows.
 */
export const FIXTURE_PROOF_LEDGER_VARIABLE = FIXTURE_LEDGER_VARIABLE;

/** The typed verdict of one realized check. There is no third verdict. */
export type FixtureProofOutcome = 'matched' | 'mismatched';

/** The exact scope and correlation of one precommitted check. */
export interface FixtureProofScope {
  readonly companyId: string;
  readonly verificationId: string;
  readonly issueKey: string;
  readonly correlation: string;
}

/** The one realized check verdict under an exact scope and correlation. */
export interface FixtureProofResultRecord extends FixtureProofScope {
  readonly outcome: FixtureProofOutcome;
  readonly observedAt: Date;
}

/**
 * The verdict that stands for this scope and correlation, or that this call realized it.
 *
 * `realized` is the row this call wrote and `standing` is the row an earlier observation wrote under
 * the same correlation: a duplicate observation never rewrites it and never realizes a second check.
 */
export type FixtureProofRealization =
  | { readonly kind: 'realized'; readonly result: FixtureProofResultRecord }
  | { readonly kind: 'standing'; readonly result: FixtureProofResultRecord };

/** One actual check entry. A slot is null only when the command supplied no canonical UUID there. */
export interface FixtureProofInvocationRecord {
  readonly invocationId: string;
  readonly companyId: string | null;
  readonly verificationId: string | null;
  readonly issueKey: string | null;
  readonly correlation: string | null;
  readonly enteredAt: Date;
}

/**
 * What the connector may do to the provider's ledger.
 *
 * `appendInvocation` resolves once the entry row is durable, before deduplication or evaluation.
 * `recordResult` answers with the verdict that stands for this scope and correlation, whether this
 * call realized it or an earlier observation did. `readResult` is a plain read of that exact scope:
 * it writes no invocation and never checks an answer.
 */
export interface FixtureProofLedger {
  appendInvocation(record: FixtureProofInvocationRecord): Promise<void>;
  recordResult(record: FixtureProofResultRecord): Promise<FixtureProofRealization>;
  readResult(scope: FixtureProofScope): Promise<FixtureProofResultRecord | null>;
  close(): Promise<void>;
}

export interface PostgresFixtureProofLedgerOptions {
  /** Plain, literal-loopback PostgreSQL DSN naming the provider's own database. */
  readonly dsn: string;
  /** The application database this ledger must not be, so the two stores stay separate. */
  readonly applicationDatabase: string;
}

interface ResultRow {
  readonly company_id: string;
  readonly verification_id: string;
  readonly issue_key: string;
  readonly correlation: string;
  readonly outcome: FixtureProofOutcome;
  readonly observed_at: Date | string;
}

/**
 * The PostgreSQL ledger of the fixture provider's proof checks.
 *
 * The DSN is checked here, not at import: it must be a plain, named, literal-loopback URL whose
 * database is not the application's. A value that cannot satisfy that is refused before the
 * connection is made, and the DSN itself is never included in a refusal.
 *
 * Every statement below is raw SQL against the provider's own tables. The application's models are
 * never used, so the client is a transport here and not a view of the application's schema.
 */
export function createPostgresFixtureProofLedger(
  options: PostgresFixtureProofLedgerOptions,
): FixtureProofLedger {
  const checked = checkLoopbackDatabaseUrlFor(FIXTURE_PROOF_LEDGER_VARIABLE, options.dsn);
  if (!checked.ok) throw new TypeError(checked.issue);
  const dsn = checked.url;
  const database = checked.database;

  const applicationDatabase = options.applicationDatabase.trim();
  if (applicationDatabase === '') {
    throw new TypeError('the application database is required: the fixture ledger has its own');
  }
  if (database === applicationDatabase) {
    throw new TypeError(
      `${FIXTURE_PROOF_LEDGER_VARIABLE} must name a database other than the application's`,
    );
  }

  let client: PrismaClient | null = null;
  function db(): PrismaClient {
    client ??= new PrismaClient({ datasourceUrl: dsn });
    return client;
  }

  /** Read the exact scope and correlation. Nothing is written and no answer is involved. */
  async function readResult(scope: FixtureProofScope): Promise<FixtureProofResultRecord | null> {
    const rows = await db().$queryRaw<ResultRow[]>`
      SELECT company_id, verification_id, issue_key, correlation, outcome, observed_at
      FROM conversations_fixture.proof_check_result
      WHERE correlation = ${scope.correlation}::uuid
        AND company_id = ${scope.companyId}::uuid
        AND verification_id = ${scope.verificationId}::uuid
        AND issue_key = ${scope.issueKey}::uuid
      LIMIT 1
    `;
    const row = rows[0];
    return row === undefined ? null : toResult(row);
  }

  /**
   * Read whatever verdict stands for this correlation, in whatever scope it was realized.
   *
   * The correlation is the server's own reservation identity, so this is the row a duplicate
   * observation has to be answered with even when it names a different scope: the caller compares the
   * identities it gets back with the ones it asked for, and a disagreement is not a verdict for its
   * slot.
   */
  async function readByCorrelation(correlation: string): Promise<FixtureProofResultRecord | null> {
    const rows = await db().$queryRaw<ResultRow[]>`
      SELECT company_id, verification_id, issue_key, correlation, outcome, observed_at
      FROM conversations_fixture.proof_check_result
      WHERE correlation = ${correlation}::uuid
      LIMIT 1
    `;
    const row = rows[0];
    return row === undefined ? null : toResult(row);
  }

  return {
    async appendInvocation(record: FixtureProofInvocationRecord): Promise<void> {
      await db().$executeRaw`
        INSERT INTO conversations_fixture.proof_check_invocation
          (invocation_id, company_id, verification_id, issue_key, correlation, entered_at)
        VALUES (
          ${record.invocationId}::uuid,
          ${record.companyId}::uuid,
          ${record.verificationId}::uuid,
          ${record.issueKey}::uuid,
          ${record.correlation}::uuid,
          ${record.enteredAt}
        )
      `;
    },

    async recordResult(record: FixtureProofResultRecord): Promise<FixtureProofRealization> {
      // The conflict target is the correlation: it is the identity of the one counted reservation, so a
      // duplicate observation under it is refused a second realized check — in this scope or in any
      // other — and a distinct correlation is its own row.
      const inserted = await db().$queryRaw<ResultRow[]>`
        INSERT INTO conversations_fixture.proof_check_result
          (company_id, verification_id, issue_key, correlation, outcome, observed_at)
        VALUES (
          ${record.companyId}::uuid,
          ${record.verificationId}::uuid,
          ${record.issueKey}::uuid,
          ${record.correlation}::uuid,
          ${record.outcome},
          ${record.observedAt}
        )
        ON CONFLICT (correlation) DO NOTHING
        RETURNING company_id, verification_id, issue_key, correlation, outcome, observed_at
      `;
      const realized = inserted[0];
      if (realized !== undefined) return { kind: 'realized', result: toResult(realized) };

      // The one realized check under this correlation stands. This call created none, so it answers
      // with that row exactly as it was committed: a duplicate observation cannot change a verdict,
      // and the caller compares the identities it receives with the ones it asked for.
      const standing = await readByCorrelation(record.correlation);
      if (standing === null) {
        throw new Error('the fixture ledger holds neither a new nor an existing proof result for this correlation');
      }
      return { kind: 'standing', result: standing };
    },

    readResult,

    async close(): Promise<void> {
      const open = client;
      client = null;
      if (open !== null) await open.$disconnect();
    },
  };
}

function toResult(row: ResultRow): FixtureProofResultRecord {
  return {
    companyId: row.company_id,
    verificationId: row.verification_id,
    issueKey: row.issue_key,
    correlation: row.correlation,
    outcome: row.outcome,
    observedAt: toDate(row.observed_at),
  };
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}
