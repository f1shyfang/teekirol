/**
 * Unit checks for the bounded issuance read, without a database.
 *
 * The statement's rows are synthetic and shaped exactly as the production read returns them; the
 * statement itself is the port's own, run on a fake transaction that captures what it was handed. So
 * what is checked here is what this package settles before a row is touched — the six identities the
 * caller already holds are the whole binding, the verified record, the admitted receipt, the *current*
 * case and the proven origin are the predicates, the lookup is capped at two rows — and then the
 * classification those rows produce. The schema, the migration and the real statement are covered by
 * the postgres suites.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { RepositoryContext } from '../../src/context.js';
import {
  createConversationIssuanceRepository,
  type IssuanceRepositories,
  type UnactivatedIssuanceLookupInput,
  type UnactivatedIssuanceRead,
} from '../../src/repositories/conversation-issuance.js';

const COMPANY = '11111111-1111-4111-8111-111111111111';
const OTHER_COMPANY = '11111111-1111-4111-8111-111111111112';
const CONVERSATION = '33333333-3333-4333-8333-333333333333';
const CASE = '77777777-7777-4777-8777-777777777777';
const PRINCIPAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ADDRESS = 'conversations-address_00000000-0000-4000-8000-000000000001';
const INTENT = '77777777-7777-4777-8777-7777777777aa';
const OTHER_INTENT = '77777777-7777-4777-8777-7777777777bb';
const CLIENT_MESSAGE = '55555555-5555-4555-8555-5555555555aa';
const VERIFICATION = '88888888-8888-4888-8888-888888888888';
const NOW = new Date('2030-01-01T00:00:00.000Z');
const TERMINAL_AT = new Date('2030-01-01T00:00:00.000Z');
const EXPIRES_AT = new Date('2030-01-01T00:05:00.000Z');

/** The six identities a caller already holds: the read's whole binding, and nothing a caller names. */
const HELD: UnactivatedIssuanceLookupInput = {
  companyId: COMPANY,
  conversationId: CONVERSATION,
  caseId: CASE,
  principalId: PRINCIPAL,
  ownerId: OWNER,
  address: ADDRESS,
};

/** One row exactly as the bounded statement returns it. */
interface Row {
  readonly intentId: string;
  readonly clientMessageId: string;
  readonly verificationId: string;
  readonly state: string;
  readonly terminalAt: Date | null;
  readonly expiresAt: Date;
  readonly activated: boolean;
  readonly historyResolved: boolean;
  readonly terminalUnactivated: boolean;
}

function row(overrides: Partial<Row> = {}): Row {
  return {
    intentId: INTENT,
    clientMessageId: CLIENT_MESSAGE,
    verificationId: VERIFICATION,
    state: 'prepared',
    // Only the never-activated terminal shape carries this instant; the statement returns null for a
    // live intent.
    terminalAt: null,
    expiresAt: EXPIRES_AT,
    activated: false,
    historyResolved: false,
    terminalUnactivated: false,
    ...overrides,
  };
}

/** One statement the port ran: its bound values in order, and the text they were bound into. */
interface Statement {
  readonly sql: string;
  readonly values: readonly unknown[];
}

/**
 * The production read on a fake transaction.
 *
 * The rows are synthetic, but the port is the deployed one: `createConversationIssuanceRepository`
 * builds the statement, binds the values and classifies the rows it gets back, so a check here is a
 * check of the code that runs, not of a copy of it.
 */
function reader(rows: readonly Row[]): {
  readonly read: (input: UnactivatedIssuanceLookupInput) => Promise<UnactivatedIssuanceRead>;
  readonly statements: Statement[];
} {
  const statements: Statement[] = [];
  const tx = {
    async $queryRaw(query: Statement) {
      statements.push({ sql: query.sql, values: query.values });
      return rows;
    },
  };
  const repository = createConversationIssuanceRepository(
    { tx, companyId: COMPANY, clock: () => NOW, claimLeaseMs: 60_000 } as unknown as RepositoryContext,
    {} as unknown as IssuanceRepositories,
  );
  return { read: (input) => repository.readUnactivatedIssuance(input), statements };
}

/** The one answer these rows produce, through the production port. */
async function answerOf(rows: readonly Row[]): Promise<UnactivatedIssuanceRead> {
  return reader(rows).read(HELD);
}

test('the read binds exactly the six identities the caller holds, in one capped statement', async () => {
  const { read, statements } = reader([
    row({ state: 'expired', terminalAt: TERMINAL_AT, terminalUnactivated: true }),
  ]);

  const answer = await read(HELD);

  // One statement, and one answer.
  assert.equal(statements.length, 1);
  const statement = statements[0];
  if (statement === undefined) return assert.fail('a statement was expected');
  // Exactly the six held identities, in the order the statement binds them: the conversation's owner
  // and private address, then this company, this conversation, this case and this principal.
  assert.deepEqual(statement.values, [OWNER, ADDRESS, COMPANY, CONVERSATION, CASE, PRINCIPAL]);
  // The bound cap: two rows at most, and the newest-ended intent first.
  assert.ok(statement.sql.includes('LIMIT 2'));
  assert.ok(statement.sql.includes('ORDER BY i."terminalAt" DESC NULLS LAST, i."intentId" DESC'));
  // The verified record an activation requires, joined as the challenge read joins it — and the
  // intent's own verification id selected beside it, so the fallback hands the caller both identities
  // a bounded re-read has to name.
  assert.ok(statement.sql.includes('LEFT JOIN "VerificationRecord" v'));
  assert.match(statement.sql, /SELECT[\s\S]*?i\."verificationId"/);
  assert.ok(statement.sql.includes('v."verificationId" = i."verificationId"'));
  assert.ok(statement.sql.includes('v."caseId" = i."caseId"'));
  // The admitted receipt of the exact `(C, M)`, still accepted or already spent by retention.
  assert.ok(statement.sql.includes('LEFT JOIN "ConversationReceipt" r'));
  assert.ok(statement.sql.includes(`r."state" IN ('accepted', 'spent')`));
  // The conversation's *current* case, its owner and its own private address.
  assert.ok(statement.sql.includes('c."caseId" = i."caseId"'));
  assert.ok(statement.sql.includes('c."ownerId" = ?::uuid'));
  assert.ok(statement.sql.includes('c."address" = ?'));
  // The case's proven `conversations_v1` read-and-handoff origin.
  assert.ok(statement.sql.includes(`o."origin" = 'conversations_v1'`));
  assert.ok(statement.sql.includes(`o."classification" = 'proven'`));
  assert.ok(statement.sql.includes(`o."capability" = 'read_and_handoff'`));
  // And the benign row it describes: the never-activated terminal fact, and nothing more.
  assert.deepEqual(answer, {
    kind: 'terminal',
    issuance: {
      intentId: INTENT,
      clientMessageId: CLIENT_MESSAGE,
      state: 'expired',
      terminalAt: TERMINAL_AT,
      expiresAt: EXPIRES_AT,
    },
  });
});

test('another tenant is refused before the statement is built', async () => {
  const { read, statements } = reader([]);

  await assert.rejects(() => read({ ...HELD, companyId: OTHER_COMPANY }));
  assert.equal(statements.length, 0);
});

test('no row is no issuance fact at all', async () => {
  assert.deepEqual(await answerOf([]), { kind: 'absent' });
});

test('two exact candidates are an ambiguity this read refuses to resolve', async () => {
  // Two terminal rows, and a terminal row beside a later live one: neither is answered as the
  // conversation's issuance, so no superseded stage is reported beside the issuance that replaced it.
  const terminalExpired = row({ state: 'expired', terminalAt: TERMINAL_AT, terminalUnactivated: true });
  const terminalWithheld = row({
    intentId: OTHER_INTENT,
    state: 'unavailable',
    terminalAt: TERMINAL_AT,
    terminalUnactivated: true,
  });
  const live = row({ intentId: OTHER_INTENT, state: 'prepared' });

  assert.deepEqual(await answerOf([terminalExpired, terminalWithheld]), { kind: 'ambiguous' });
  assert.deepEqual(await answerOf([terminalExpired, live]), { kind: 'ambiguous' });
});

test('only the stage the issuance stage still owns is pending', async () => {
  // A genuinely prepared or contacting issuance is the issuance stage's own next step.
  assert.deepEqual(await answerOf([row({ state: 'prepared' })]), { kind: 'pending' });
  assert.deepEqual(await answerOf([row({ state: 'contacting' })]), { kind: 'pending' });
});

test('an unclassifiable row is unresolved, never a pending issuance and never a stage', async () => {
  // A terminal stage whose admitted receipt is not among the ones this read joins: the row is not the
  // schema's never-activated terminal shape, and it is not a stage the issuance stage still owns.
  assert.deepEqual(
    await answerOf([row({ state: 'expired', terminalAt: TERMINAL_AT, terminalUnactivated: false })]),
    { kind: 'unresolved' },
  );
  // A stage no enum of this schema spells.
  assert.deepEqual(
    await answerOf([row({ state: 'superseded', terminalAt: TERMINAL_AT, terminalUnactivated: true })]),
    { kind: 'unresolved' },
  );
  // A marked row without the instant that marked it.
  assert.deepEqual(
    await answerOf([row({ state: 'expired', terminalAt: null, terminalUnactivated: true })]),
    { kind: 'unresolved' },
  );
});

test('a never-activated terminal intent is that terminal fact and nothing more', async () => {
  for (const state of ['expired', 'unavailable'] as const) {
    assert.deepEqual(
      await answerOf([row({ state, terminalAt: TERMINAL_AT, terminalUnactivated: true })]),
      {
        kind: 'terminal',
        issuance: {
          intentId: INTENT,
          clientMessageId: CLIENT_MESSAGE,
          state,
          terminalAt: TERMINAL_AT,
          expiresAt: EXPIRES_AT,
        },
      },
    );
  }
});

test('an activated intent is described by the history its activation requires', async () => {
  // The record joins exactly as the challenge read joins it: the challenge read was merely taken
  // before that activation committed.
  assert.deepEqual(
    await answerOf([row({ state: 'active', activated: true, historyResolved: true })]),
    { kind: 'activated_with_history', clientMessageId: CLIENT_MESSAGE, verificationId: VERIFICATION },
  );
  // The record does not join: a required relation this release cannot resolve, reported as such and
  // never as pending, as a terminal stage or as a success.
  assert.deepEqual(await answerOf([row({ state: 'active', activated: true })]), {
    kind: 'activated_without_history',
  });
});

test('an activated intent is never reported as the pre-activation terminal fact', async () => {
  // Even a terminal stage with its receipt still present: the activation marker is what decides, so
  // the row describes an activated issuance whose record this read did or did not resolve.
  for (const historyResolved of [true, false]) {
    assert.deepEqual(
      await answerOf([
        row({
          state: 'expired',
          terminalAt: TERMINAL_AT,
          terminalUnactivated: true,
          activated: true,
          historyResolved,
        }),
      ]),
      historyResolved
        ? {
            kind: 'activated_with_history',
            clientMessageId: CLIENT_MESSAGE,
            verificationId: VERIFICATION,
          }
        : { kind: 'activated_without_history' },
    );
  }
});
