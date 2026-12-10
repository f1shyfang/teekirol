/**
 * The explicit, programmatic fixture configuration of the Conversations issuance lifecycle.
 *
 * The preparation-only foundation needs no provider. Everything this module enables — one real
 * fixture issue call, its durable ledger, activation and the one verification prompt — is opted into
 * separately and explicitly, and it refuses to be half-opted-into:
 *
 *  * it is a programmatic value, never an environment variable of the running pilot, so nothing
 *    starts outside a caller that asked for it;
 *  * the ledger is a database of its own, named by a plain literal-loopback URL, and it has to be a
 *    different database from the application's: the provider's state is the provider's, and a
 *    reviewer has to be able to count it without reading the application's rows;
 *  * the handle key must be a distinct piece of synthetic fixture material, in its own domain, so a
 *    derived handle is unrelated to every other digest this composition derives.
 *
 * A composition that passes no lifecycle configuration behaves exactly as the preparation-only
 * fixture did: an intent is prepared, and nothing contacts a provider.
 */
import type { GuardFingerprintKey } from '@teekirol/guardrails';

import type { ConciergeConfig } from '../concierge/config.js';
import { DATABASE_VARIABLE, checkLoopbackDatabaseUrlFor } from './database-url.js';
import { FIXTURE_LEDGER_VARIABLE } from './fixture-issuance-ledger.js';

/** The explicit lifecycle option: the provider's own ledger and the handle key material. */
export interface ConversationIssuanceFixtureConfig {
  /** Plain, literal-loopback PostgreSQL DSN naming the fixture ledger's own database. */
  readonly ledgerDsn: string;
  /** Synthetic fixture key material for the provider handle, in its own domain. Never logged. */
  readonly handleKey: GuardFingerprintKey;
}

/**
 * The lifecycle option is refused before anything is constructed unless it is a local fixture.
 *
 * The ledger must be a plain, named, literal-loopback URL with no overrides, and its database must
 * not be the application's. A refusal names the variable and never quotes a value.
 */
export function assertIssuanceFixtureIsLocal(
  config: ConciergeConfig,
  issuance: ConversationIssuanceFixtureConfig,
): void {
  const issues: string[] = [];

  const application = checkLoopbackDatabaseUrlFor(DATABASE_VARIABLE, config.databaseUrl);
  if (!application.ok) {
    // The foundation's own gate already refuses this; repeat it so a lifecycle can never be composed
    // against an application store whose name could not be compared.
    issues.push(application.issue);
  }

  const ledger = checkLoopbackDatabaseUrlFor(FIXTURE_LEDGER_VARIABLE, issuance.ledgerDsn);
  if (!ledger.ok) {
    issues.push(ledger.issue);
  } else if (application.ok && ledger.database === application.database) {
    issues.push(
      `${FIXTURE_LEDGER_VARIABLE} must name a database other than the application's: the fixture provider owns its own ledger`,
    );
  }

  const key = issuance.handleKey;
  if (
    typeof key !== 'object' ||
    key === null ||
    typeof key.keyVersion !== 'string' ||
    key.keyVersion.trim() === '' ||
    typeof key.secret !== 'string' ||
    key.secret.length < 32
  ) {
    issues.push(
      'the fixture handle key must carry a non-empty key version and at least 32 characters of synthetic key material',
    );
  }

  if (issues.length > 0) {
    throw new TypeError(`the Conversations issuance fixture configuration is refused:\n- ${issues.join('\n- ')}`);
  }
}
