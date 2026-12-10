/**
 * The explicit, programmatic proof-check fixture of the Conversations foundation.
 *
 * The issuance fixture already owns a provider: one accepted issue per issue key, in a database of its
 * own. The proof port is that same provider seen through its second seam — the typed verdict of the
 * slot reserved for one accepted challenge — so this option carries no ledger of its own and no key
 * material of its own. It names the provider it is opting into, and it is refused unless that name is
 * exactly the one the composed issuance fixture bound:
 *
 *  * it is a programmatic value, never an environment variable of the running pilot, so nothing starts
 *    outside a caller that asked for it;
 *  * the ledger is the fixture provider's own database — a plain, literal-loopback URL whose database
 *    is not the application's — so a reviewer can count the provider's calls and verdicts without
 *    reading the application's rows;
 *  * the handle key is the synthetic fixture material the issuance port derives its acceptance handle
 *    under, so the handle a slot is checked against is the accepted issue's own and not a second
 *    derivation of it.
 *
 * A composition that passes no proof configuration composes no proof port at all: the issuance
 * lifecycle still activates and prompts, and nothing can present or settle a code.
 */
import type { GuardFingerprintKey } from '@teekirol/guardrails';

import type { ConciergeConfig } from '../concierge/config.js';
import { checkLoopbackDatabaseUrlFor } from './database-url.js';
import { FIXTURE_LEDGER_VARIABLE } from './fixture-issuance-ledger.js';
import { assertIssuanceFixtureIsLocal, type ConversationIssuanceFixtureConfig } from './fixture-issuance-config.js';

/**
 * The explicit proof option: the fixture provider it belongs to and the key it derives handles under.
 *
 * Both values have to be the composed issuance fixture's own, and the refusal below says so rather
 * than silently substituting them: two providers, or two handle domains, would be two different
 * answers to "was this code right".
 */
export interface ConversationProofFixtureConfig {
  /** Plain, literal-loopback PostgreSQL DSN naming the fixture provider's own database. */
  readonly ledgerDsn: string;
  /** The synthetic fixture handle key the issuance port derives acceptance handles under. */
  readonly handleKey: GuardFingerprintKey;
}

/**
 * The proof option is refused before anything is constructed unless it is the same local fixture.
 *
 * The checks are the issuance fixture's own — a programmatic option, one loopback provider database
 * that is not the application's, and a handle key with real material — plus the two equalities that
 * make the two ports one provider.
 */
export function assertProofFixtureIsLocal(
  config: ConciergeConfig,
  proof: ConversationProofFixtureConfig,
  issuance: ConversationIssuanceFixtureConfig,
): void {
  const issues: string[] = [];
  try {
    assertIssuanceFixtureIsLocal(config, proof);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'the proof fixture configuration is refused';
    issues.push(...message.split('\n').filter((line) => line.startsWith('- ')).map((line) => line.slice(2)));
  }

  const ledger = checkLoopbackDatabaseUrlFor(FIXTURE_LEDGER_VARIABLE, proof.ledgerDsn);
  const issuanceLedger = checkLoopbackDatabaseUrlFor(FIXTURE_LEDGER_VARIABLE, issuance.ledgerDsn);
  if (ledger.ok && issuanceLedger.ok && ledger.database !== issuanceLedger.database) {
    issues.push(
      `${FIXTURE_LEDGER_VARIABLE} must be the database the issuance fixture already bound: one provider owns the accepted issue and the verdict of its slot`,
    );
  }

  const key = proof.handleKey;
  if (
    typeof key === 'object' &&
    key !== null &&
    (key.keyVersion !== issuance.handleKey.keyVersion || key.secret !== issuance.handleKey.secret)
  ) {
    issues.push(
      'the proof handle key must be exactly the issuance fixture handle key: a slot is checked against the accepted issue\'s own handle',
    );
  }

  if (issues.length > 0) {
    throw new TypeError(`the Conversations proof fixture configuration is refused:\n- ${issues.join('\n- ')}`);
  }
}
