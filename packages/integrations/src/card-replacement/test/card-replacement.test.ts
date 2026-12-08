import assert from 'node:assert/strict';
import test from 'node:test';

import type { Money } from '@teekirol/shared-types';

import type {
  CardReplacementExecutionResult,
  CardReplacementLookupResult,
  CardReplacementReadResult,
} from '../connector.js';
import { createFixtureCardReplacementConnector } from '../fixture-fake.js';
import { CARD_REPLACEMENT_FIXTURE, CARD_REPLACEMENT_FIXTURE_SELECTION } from '../fixtures.js';
import { cardReplacementParametersDigest, MASKED_PAN_PATTERN } from '../parameters.js';
import type {
  CardReplacementQuote,
  CardReplacementReadModel,
  CardReplacementExecuteRequest,
} from '../types.js';
import {
  cardholderA,
  cardholderB,
  contextFor,
  executeContextFor,
  executeRequestFor,
  FIXED_NOW,
  readRequestFor,
  scenarioClock,
  selectionA,
} from './support/scenario.js';

/**
 * Behaviour of the fixture card replacement connector.
 *
 * These are fixture results, not provider evidence: no card issuer has been selected, so
 * every assertion below proves the concierge refuses the wrong thing and reports what a
 * real issuer would have to report — not that an issuer behaves this way.
 */

const AUD = (amountMinor: number): Money => ({ amountMinor, currency: 'AUD' });

function readModel(result: CardReplacementReadResult): CardReplacementReadModel {
  if (result.status !== 'ok') {
    throw new Error(`expected the read to succeed, got ${result.status}: ${result.error.detail}`);
  }
  return result.data;
}

function readFailure(result: CardReplacementReadResult): string {
  if (result.status !== 'failed') {
    throw new Error(`expected the read to fail, got ${result.status}`);
  }
  return result.error.code;
}

function quoteFrom(model: CardReplacementReadModel): CardReplacementQuote {
  if (model.quote === null) {
    throw new Error('expected the read to price the selection');
  }
  return model.quote;
}

function confirmed(result: CardReplacementExecutionResult) {
  if (result.status !== 'confirmed') {
    const detail = 'error' in result ? result.error?.detail : undefined;
    throw new Error(`expected the execution to be confirmed, got ${result.status}: ${detail ?? ''}`);
  }
  const receipt = result.data;
  if (!receipt) {
    throw new Error('a confirmed execution must carry the issuer receipt');
  }
  return { reference: result.externalReference, receipt };
}

function rejection(result: CardReplacementExecutionResult): string {
  if (result.status !== 'rejected') {
    throw new Error(`expected a rejection, got ${result.status}`);
  }
  return result.error.code;
}

function unknownReason(result: CardReplacementExecutionResult): string {
  if (result.status !== 'unknown') {
    throw new Error(`expected an unknown outcome, got ${result.status}`);
  }
  assert.equal(result.error?.code, 'gateway_timeout');
  return result.reason;
}

function lookup(result: CardReplacementLookupResult) {
  return result;
}

test('a read returns masks and approved destinations, never a card number', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const model = readModel(
    await connector.read(readRequestFor(cardholderA), contextFor(cardholderA)),
  );

  assert.equal(model.accountRef, cardholderA.accountRef);
  assert.equal(model.cards.length, 3);
  for (const card of model.cards) {
    assert.match(card.maskedPan, MASKED_PAN_PATTERN);
    assert.ok(!/\d{12,}/.test(card.maskedPan), 'a mask never carries a full card number');
  }
  assert.equal(model.approvedAddresses.length, 2);
  assert.equal(
    model.approvedAddresses.find((address) => address.addressRef === 'addr_fx_a_work')?.status,
    'removed',
  );
  assert.equal(model.quote, null, 'a read without a selection prices nothing');
});

test('a read with a selection prices the fee and explains the effects before confirmation', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );

  assert.deepEqual(quote.fee, AUD(1200));
  assert.equal(quote.parameters.feeMinor, 1200);
  assert.equal(quote.parameters.cardRef, CARD_REPLACEMENT_FIXTURE_SELECTION.cardRef);
  assert.equal(quote.parameters.addressRef, CARD_REPLACEMENT_FIXTURE_SELECTION.addressRef);
  assert.equal(quote.parametersDigest, cardReplacementParametersDigest(quote.parameters));
  assert.equal(quote.materialEffects.length, 3);
  assert.equal(quote.effects.length, 4);
  assert.match(quote.effects[0], /A replacement fee of AUD 12\.00 applies\./);
  assert.match(quote.effects[1], /card ending 4242 is blocked as soon as the replacement is ordered/);
  assert.match(quote.effects[2], /approved destination: Home address \(AU\)/);
  assert.match(quote.effects[3], /Estimated delivery between 9 March 2026 and 12 March 2026\./);
  assert.equal(quote.expiresAt, '2026-03-04T02:45:00.000Z');
});

test('a zero-fee reason still explains the fee and still binds it', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const quote = quoteFrom(
    readModel(
      await connector.read(
        readRequestFor(cardholderA, selectionA({ reason: 'stolen' })),
        contextFor(cardholderA),
      ),
    ),
  );

  assert.deepEqual(quote.fee, AUD(0));
  assert.equal(quote.effects[0], 'No replacement fee applies.');
});

test('a confirmed execution reports the issuer reference, order status and receipt', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );

  const { reference, receipt } = confirmed(
    await connector.execute(executeRequestFor(quote), executeContextFor(cardholderA)),
  );

  assert.equal(reference, 'CR-1001');
  assert.equal(receipt.orderReference, reference);
  assert.equal(receipt.orderStatus, 'ordered');
  assert.equal(receipt.card.cardRef, quote.parameters.cardRef);
  assert.equal(receipt.card.maskedPan, quote.parameters.maskedPan);
  assert.equal(receipt.deliveryAddressRef, quote.parameters.addressRef);
  assert.deepEqual(receipt.fee, AUD(1200));
  assert.equal(receipt.replayed, false);
  assert.equal(receipt.previousCard.confirmed, true);
  assert.equal(
    receipt.previousCard.confirmed ? receipt.previousCard.confirmedStatus : null,
    'blocked_on_issue',
  );
  assert.deepEqual(receipt.deliveryEstimate, { earliestDate: '2026-03-09', latestDate: '2026-03-12' });
  assert.equal(connector.orders(cardholderA.accountRef).length, 1);
});

test('a fee that changes after the quote cannot be executed under the old confirmation', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );

  connector.setFee(cardholderA.accountRef, 'lost', AUD(1800));

  assert.equal(
    rejection(await connector.execute(executeRequestFor(quote), executeContextFor(cardholderA))),
    'quote_superseded',
  );
  assert.equal(connector.orders(cardholderA.accountRef).length, 0, 'nothing was written');

  const regrouped = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );
  assert.deepEqual(regrouped.fee, AUD(1800));
  assert.notEqual(regrouped.parametersDigest, quote.parametersDigest);
  confirmed(
    await connector.execute(
      executeRequestFor(regrouped),
      executeContextFor(cardholderA, 'card.replace-case-0002'),
    ),
  );
});

test('a changed previous-card outcome invalidates the quote', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );

  connector.setPreviousCardOutcome(cardholderA.accountRef, {
    confirmed: false,
    reason: 'issuer_did_not_report',
  });

  assert.equal(
    rejection(await connector.execute(executeRequestFor(quote), executeContextFor(cardholderA))),
    'quote_superseded',
  );
  assert.equal(connector.orders(cardholderA.accountRef).length, 0);
});

test('a delivery estimate change is reported from the issuer, not treated as a quote change', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );

  connector.setDeliveryEstimate(cardholderA.accountRef, {
    earliestDate: '2026-03-11',
    latestDate: '2026-03-14',
  });

  const { receipt } = confirmed(
    await connector.execute(executeRequestFor(quote), executeContextFor(cardholderA)),
  );
  assert.deepEqual(receipt.deliveryEstimate, { earliestDate: '2026-03-11', latestDate: '2026-03-14' });
});

test('an expired quote is refused', async () => {
  const clock = scenarioClock();
  const connector = createFixtureCardReplacementConnector({ clock: clock.clock });
  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );

  clock.advance(16);

  assert.equal(
    rejection(await connector.execute(executeRequestFor(quote), executeContextFor(cardholderA))),
    'quote_expired',
  );
});

test('a mask that does not identify the selected card is refused', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );

  const swapped = { ...quote.parameters, maskedPan: '•••• •••• •••• 1881' };
  const request = executeRequestFor(quote, {
    parameters: swapped,
    parametersDigest: cardReplacementParametersDigest(swapped),
  });

  assert.equal(rejection(await connector.execute(request, executeContextFor(cardholderA))), 'card_selection_mismatch');
  assert.equal(connector.orders(cardholderA.accountRef).length, 0);
});

test('a card the issuer cancels after the quote is refused', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );

  connector.setCardStatus(cardholderA.accountRef, quote.parameters.cardRef, 'cancelled');

  assert.equal(
    rejection(await connector.execute(executeRequestFor(quote), executeContextFor(cardholderA))),
    'card_not_replaceable',
  );
});

test('an unknown replacement reason is refused at read time', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const result = await connector.read(
    readRequestFor(cardholderA, selectionA({ reason: 'banana' as never })),
    contextFor(cardholderA),
  );

  assert.equal(readFailure(result), 'invalid_request');
});

test('a cancelled card is refused at read time as well', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const result = await connector.read(
    readRequestFor(cardholderA, selectionA({ cardRef: 'card_fx_a_7003' })),
    contextFor(cardholderA),
  );

  assert.equal(readFailure(result), 'card_not_replaceable');
});

test('a destination withdrawn after the quote is refused', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );

  connector.setAddressStatus(cardholderA.accountRef, quote.parameters.addressRef, 'removed');

  assert.equal(
    rejection(await connector.execute(executeRequestFor(quote), executeContextFor(cardholderA))),
    'address_not_approved',
  );
});

test('a destination that was never approved cannot be read as an offer', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const result = await connector.read(
    readRequestFor(cardholderA, selectionA({ addressRef: 'addr_fx_a_work' })),
    contextFor(cardholderA),
  );

  assert.equal(readFailure(result), 'address_not_approved');
});

test('an issuer rejection writes nothing and carries no reference', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );

  connector.enqueueExecuteFault(cardholderA.accountRef, {
    kind: 'issuer_rejection',
    code: 'card_blocked',
    detail: 'The issuer blocked this card type for replacement orders.',
  });

  const result = await connector.execute(executeRequestFor(quote), executeContextFor(cardholderA));
  assert.equal(rejection(result), 'card_blocked');
  assert.equal(connector.orders(cardholderA.accountRef).length, 0);
  assert.deepEqual(
    await connector.lookupByOperationKey(
      executeContextFor(cardholderA).operationKey,
      contextFor(cardholderA),
    ),
    { status: 'not_found', observedAt: FIXED_NOW },
  );
});

test('a repeated operation key returns the original order and does not place a second', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );

  const first = confirmed(await connector.execute(executeRequestFor(quote), executeContextFor(cardholderA)));
  const second = confirmed(await connector.execute(executeRequestFor(quote), executeContextFor(cardholderA)));

  assert.equal(second.reference, first.reference);
  assert.equal(second.receipt.replayed, true);
  assert.equal(connector.orders(cardholderA.accountRef).length, 1, 'one logical write, one order');

  const found = lookup(
    await connector.lookupByOperationKey(
      executeContextFor(cardholderA).operationKey,
      contextFor(cardholderA),
    ),
  );
  assert.equal(found.status, 'found');
  if (found.status === 'found') {
    assert.equal(found.lookup.externalReference, first.reference);
    assert.equal(found.lookup.status, 'confirmed');
  }
});

test('without an idempotent provider a repeated key would place a second order', async () => {
  const connector = createFixtureCardReplacementConnector({
    clock: scenarioClock().clock,
    guarantees: { idempotentWrite: false, lookupSupported: true },
  });
  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );

  const first = confirmed(await connector.execute(executeRequestFor(quote), executeContextFor(cardholderA)));
  const second = confirmed(await connector.execute(executeRequestFor(quote), executeContextFor(cardholderA)));

  assert.notEqual(second.reference, first.reference);
  assert.equal(connector.orders(cardholderA.accountRef).length, 2);
});

test('a timeout after the write is resolved by lookup, not by a retry', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );
  const executeContext = executeContextFor(cardholderA);

  connector.enqueueExecuteFault(cardholderA.accountRef, { kind: 'timeout_after_apply' });

  const timedOut = await connector.execute(executeRequestFor(quote), executeContext);
  assert.equal(unknownReason(timedOut), 'timeout');
  assert.equal('externalReference' in timedOut ? timedOut.externalReference : undefined, undefined);

  const found = lookup(await connector.lookupByOperationKey(executeContext.operationKey, contextFor(cardholderA)));
  assert.equal(found.status, 'found');
  if (found.status === 'found') {
    assert.deepEqual(found.lookup, {
      found: true,
      operationKey: executeContext.operationKey,
      status: 'confirmed',
      externalReference: 'CR-1001',
    });
  }
  assert.equal(connector.orders(cardholderA.accountRef).length, 1);

  // Reconciled, the coordinator may continue: the same key returns the same order.
  const replayed = confirmed(await connector.execute(executeRequestFor(quote), executeContext));
  assert.equal(replayed.reference, 'CR-1001');
  assert.equal(replayed.receipt.replayed, true);
  assert.equal(connector.orders(cardholderA.accountRef).length, 1);
});

test('a timeout before the write is reported as not found', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );
  const executeContext = executeContextFor(cardholderA);

  connector.enqueueExecuteFault(cardholderA.accountRef, { kind: 'timeout_before_apply' });

  assert.equal(unknownReason(await connector.execute(executeRequestFor(quote), executeContext)), 'timeout');
  assert.equal(
    lookup(await connector.lookupByOperationKey(executeContext.operationKey, contextFor(cardholderA))).status,
    'not_found',
  );
  assert.equal(connector.orders(cardholderA.accountRef).length, 0);
});

test('a failing lookup leaves the outcome unknown for review', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );
  const executeContext = executeContextFor(cardholderA);

  connector.enqueueExecuteFault(cardholderA.accountRef, { kind: 'timeout_after_apply' });
  connector.enqueueLookupFault(cardholderA.accountRef, { kind: 'lookup_unavailable' });
  await connector.execute(executeRequestFor(quote), executeContext);

  const result = lookup(await connector.lookupByOperationKey(executeContext.operationKey, contextFor(cardholderA)));
  assert.equal(result.status, 'unavailable');
  if (result.status === 'unavailable') {
    assert.equal(result.error.code, 'lookup_unavailable');
  }
});

test('a provider without lookup support cannot resolve an unknown outcome', async () => {
  const connector = createFixtureCardReplacementConnector({
    clock: scenarioClock().clock,
    guarantees: { idempotentWrite: false, lookupSupported: false },
  });
  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );
  const executeContext = executeContextFor(cardholderA);

  connector.enqueueExecuteFault(cardholderA.accountRef, { kind: 'timeout_after_apply' });
  await connector.execute(executeRequestFor(quote), executeContext);

  const result = lookup(await connector.lookupByOperationKey(executeContext.operationKey, contextFor(cardholderA)));
  assert.equal(result.status, 'unavailable');
  if (result.status === 'unavailable') {
    assert.equal(result.error.code, 'lookup_not_supported');
  }
});

test('a case in another company cannot read, write or look up this account', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const foreignContext = {
    companyId: cardholderB.companyId,
    caseId: cardholderA.caseId,
    correlationId: 'card-replacement-test',
  };

  assert.equal(readFailure(await connector.read(readRequestFor(cardholderA), foreignContext)), 'scope_not_authorised');

  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );
  const rejectedExecute = await connector.execute(
    executeRequestFor(quote),
    { ...foreignContext, operationKey: 'card.replace-case-0003' },
  );
  assert.equal(rejection(rejectedExecute), 'scope_not_authorised');

  const rejectedLookup = lookup(
    await connector.lookupByOperationKey('card.replace-case-0003', foreignContext),
  );
  assert.equal(rejectedLookup.status, 'unavailable');
  if (rejectedLookup.status === 'unavailable') {
    assert.equal(rejectedLookup.error.code, 'scope_not_authorised');
  }
});

test('a case cannot act on an account it is not authorised for', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });

  assert.equal(
    readFailure(
      await connector.read({ accountRef: cardholderB.accountRef }, contextFor(cardholderA)),
    ),
    'account_not_authorised',
  );

  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );
  const foreignParameters = { ...quote.parameters, accountRef: cardholderB.accountRef };
  const request = executeRequestFor(quote, {
    parameters: foreignParameters,
    parametersDigest: cardReplacementParametersDigest(foreignParameters),
  });

  assert.equal(
    rejection(await connector.execute(request, executeContextFor(cardholderA))),
    'account_not_authorised',
  );
});

test('a card from another account is refused', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  assert.equal(
    readFailure(
      await connector.read(
        readRequestFor(cardholderA, selectionA({ cardRef: 'card_fx_b_9911' })),
        contextFor(cardholderA),
      ),
    ),
    'card_not_authorised',
  );
});

test('a quote from one scope cannot be executed in another', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );

  // Cardholder B's case never issued this quote, so it owns no priced offer to execute.
  const borrowedParameters = {
    ...quote.parameters,
    accountRef: cardholderB.accountRef,
    cardRef: 'card_fx_b_9911',
    maskedPan: '•••• •••• •••• 9911',
    addressRef: 'addr_fx_b_home',
  };
  const result = await connector.execute(
    executeRequestFor(quote, {
      parameters: borrowedParameters,
      parametersDigest: cardReplacementParametersDigest(borrowedParameters),
    }),
    executeContextFor(cardholderB),
  );
  assert.equal(rejection(result), 'unknown_quote');
});

test('an unknown quote id is refused', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );

  const result = await connector.execute(
    executeRequestFor(quote, { quoteId: 'acct_fx_a_1001-quote-99' }),
    executeContextFor(cardholderA),
  );
  assert.equal(rejection(result), 'unknown_quote');
});

test('a digest that does not bind the parameters is refused', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );

  const tampered: CardReplacementExecuteRequest = executeRequestFor(quote, {
    parametersDigest: `sha256:${'0'.repeat(64)}`,
  });
  assert.equal(
    rejection(await connector.execute(tampered, executeContextFor(cardholderA))),
    'parameters_digest_mismatch',
  );
});

test('a full card number in the parameters is refused, not masked on the way in', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );

  const unmasked = { ...quote.parameters, maskedPan: '4242424242424242' };
  const request = executeRequestFor(quote, {
    parameters: unmasked,
    parametersDigest: cardReplacementParametersDigest(unmasked),
  });

  assert.equal(
    rejection(await connector.execute(request, executeContextFor(cardholderA))),
    'unmasked_card_reference',
  );
});

test('a verification secret in the request is refused', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );

  const withSecret = {
    ...executeRequestFor(quote),
    parameters: { ...quote.parameters, pan: '4242424242424242' },
  };

  assert.equal(
    rejection(await connector.execute(withSecret, executeContextFor(cardholderA))),
    'secret_in_parameters',
  );
});

test('previous-card status and delivery estimate are reported only as the issuer gives them', async () => {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  connector.setPreviousCardOutcome(cardholderA.accountRef, {
    confirmed: false,
    reason: 'issuer_did_not_report',
  });
  connector.setDeliveryEstimate(cardholderA.accountRef, null);

  const quote = quoteFrom(
    readModel(await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA))),
  );

  assert.equal(quote.previousCard.confirmed, false);
  assert.equal(quote.deliveryEstimate, null);
  assert.match(quote.effects[1], /has not confirmed what happens to card ending 4242/);
  assert.equal(quote.effects[3], 'The issuer has not given a delivery estimate.');

  const { receipt } = confirmed(
    await connector.execute(executeRequestFor(quote), executeContextFor(cardholderA)),
  );
  assert.equal(receipt.previousCard.confirmed, false);
  assert.equal(receipt.deliveryEstimate, null, 'no estimate is invented when the issuer gives none');
});

test('the fixture declares two isolated cardholders', async () => {
  assert.equal(CARD_REPLACEMENT_FIXTURE.evidence, 'fixture_only');
  assert.equal(CARD_REPLACEMENT_FIXTURE.scopes.length, 2);
  assert.notEqual(cardholderA.companyId, cardholderB.companyId);
  assert.notEqual(cardholderA.accountRef, cardholderB.accountRef);
  assert.equal(cardholderB.deliveryEstimate, null);
  assert.equal(cardholderB.previousCardOutcome.confirmed, false);
});
