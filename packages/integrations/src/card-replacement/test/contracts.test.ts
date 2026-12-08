import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertNoVerificationSecrets,
  assertSupportedContractVersion,
  confirmationMatchesProposal,
  connectorRequestSchema,
  connectorResponseSchema,
  createActionProposal,
  executionResultFromResponse,
  findVerificationSecrets,
  isUnknownOutcome,
  operationSchema,
  parametersDigest,
  planOperationRetry,
} from '@teekirol/shared-types';
import type { Operation } from '@teekirol/shared-types';

import { createFixtureCardReplacementConnector } from '../fixture-fake.js';
import { CARD_REPLACEMENT_FIXTURE, CARD_REPLACEMENT_FIXTURE_QUOTE_DIGEST } from '../fixtures.js';
import { cardReplacementParametersDigest } from '../parameters.js';
import type { CardReplacementQuote } from '../types.js';
import {
  cardholderA,
  contextFor,
  executeContextFor,
  executeRequestFor,
  FIXED_NOW,
  readRequestFor,
  scenarioClock,
  selectionA,
} from './support/scenario.js';

/**
 * The connector against the published contracts in `@teekirol/shared-types`.
 *
 * These tests read A's schemas rather than restating them: the fixtures are built into
 * `connector-request` / `connector-response` documents that A's schemas must accept, and
 * the quote parameters are the same object a proposal, a confirmation and an operation are
 * bound to by digest. No contract is duplicated here.
 */

const OPERATION_KEY = 'card.replace-case-0001';
const OPERATION_ID = 'ffffffff-0000-4000-8000-000000000101';
const INVOCATION_ID = '55555555-0000-4000-8000-000000000101';
const PROPOSAL_ID = 'cccccccc-0000-4000-8000-000000000101';
const CONFIRMATION_ID = 'cccccccc-0000-4000-8000-000000000102';
const CUSTOMER_ID = 'aaaaaaaa-0000-4000-8000-000000000101';

async function pricedScenario(): Promise<{
  connector: ReturnType<typeof createFixtureCardReplacementConnector>;
  quote: CardReplacementQuote;
}> {
  const connector = createFixtureCardReplacementConnector({ clock: scenarioClock().clock });
  const model = await connector.read(readRequestFor(cardholderA, selectionA()), contextFor(cardholderA));
  if (model.status !== 'ok' || model.data.quote === null) {
    throw new Error('the fixture must price the default selection');
  }
  return { connector, quote: model.data.quote };
}

test('the fixture quote digest matches the pinned cross-runtime digest', async () => {
  const { quote } = await pricedScenario();
  assert.equal(quote.parametersDigest, CARD_REPLACEMENT_FIXTURE_QUOTE_DIGEST);
  assert.equal(parametersDigest(quote.parameters), CARD_REPLACEMENT_FIXTURE_QUOTE_DIGEST);
  assert.equal(cardReplacementParametersDigest(quote.parameters), CARD_REPLACEMENT_FIXTURE_QUOTE_DIGEST);
});

test('read, execute and lookup calls are valid connector-request documents', async () => {
  const { connector, quote } = await pricedScenario();

  const base = {
    contractVersion: '1.0',
    invocationId: INVOCATION_ID,
    connectorId: connector.connectorId,
    companyId: cardholderA.companyId,
    caseId: cardholderA.caseId,
    requestedAt: FIXED_NOW,
    correlationId: 'card-replacement-contract',
  };

  const read = connectorRequestSchema.parse({
    ...base,
    operation: 'read',
    payload: { accountRef: cardholderA.accountRef, selection: selectionA() },
  });
  assert.deepEqual(read.payload, { accountRef: cardholderA.accountRef, selection: selectionA() });

  const execute = connectorRequestSchema.parse({
    ...base,
    operation: 'execute',
    action: 'card.replace',
    operationId: OPERATION_ID,
    operationKey: OPERATION_KEY,
    parametersDigest: quote.parametersDigest,
    payload: quote.parameters,
  });
  assert.equal(parametersDigest(execute.payload), execute.parametersDigest);

  const lookup = connectorRequestSchema.parse({
    ...base,
    operation: 'lookup',
    operationId: OPERATION_ID,
    operationKey: OPERATION_KEY,
    payload: {},
  });
  assert.equal(lookup.operationKey, OPERATION_KEY);
});

test('a confirmed connector response maps onto the confirmed execution result', async () => {
  const { connector, quote } = await pricedScenario();
  const executed = await connector.execute(executeRequestFor(quote), executeContextFor(cardholderA));
  if (executed.status !== 'confirmed' || !executed.data) {
    throw new Error('the fixture must confirm the replacement');
  }

  const response = connectorResponseSchema.parse({
    contractVersion: '1.0',
    invocationId: INVOCATION_ID,
    connectorId: connector.connectorId,
    operation: 'execute',
    observedAt: FIXED_NOW,
    status: 'ok',
    externalReference: executed.externalReference,
    data: {
      cardRef: executed.data.card.cardRef,
      maskedPan: executed.data.card.maskedPan,
      orderStatus: executed.data.orderStatus,
      previousCardConfirmed: executed.data.previousCard.confirmed ? 'confirmed' : 'not_reported',
      deliveryEarliest: executed.data.deliveryEstimate?.earliestDate ?? 'not_provided',
    },
  });

  const result = executionResultFromResponse<{ orderStatus: string }>(response);
  assert.equal(result.status, 'confirmed');
  if (result.status === 'confirmed') {
    assert.equal(result.externalReference, executed.externalReference);
    assert.equal(result.data?.orderStatus, 'ordered');
  }
});

test('a timeout after the write stays unknown on the wire and must be reconciled first', async () => {
  const { quote } = await pricedScenario();

  const response = connectorResponseSchema.parse({
    contractVersion: '1.0',
    invocationId: INVOCATION_ID,
    connectorId: CARD_REPLACEMENT_FIXTURE.connectorId,
    operation: 'execute',
    observedAt: FIXED_NOW,
    status: 'unknown',
    error: { code: 'gateway_timeout', detail: 'no response before the deadline', retryable: false },
  });
  const result = executionResultFromResponse(response);
  assert.equal(result.status, 'unknown', 'an unknown outcome is never mapped to a rejection');

  const operation: Operation = operationSchema.parse({
    contractVersion: '1.0',
    operationId: OPERATION_ID,
    operationKey: OPERATION_KEY,
    companyId: cardholderA.companyId,
    caseId: cardholderA.caseId,
    proposalId: PROPOSAL_ID,
    action: 'card.replace',
    parametersDigest: quote.parametersDigest,
    requestedAt: FIXED_NOW,
    status: 'unknown',
    statusDetail: 'timeout_after_write',
    attempts: [{ attemptNumber: 1, operationKey: OPERATION_KEY, startedAt: FIXED_NOW, outcome: 'unknown' }],
    requiresReconciliation: true,
    connector: {
      connectorId: CARD_REPLACEMENT_FIXTURE.connectorId,
      idempotentWrite: true,
      lookupSupported: true,
    },
  });

  assert.equal(isUnknownOutcome(operation), true);
  assert.equal(planOperationRetry(operation).retry, 'reconcile_first');
});

test('a confirmation is bound to the quoted parameters and breaks when the fee changes', async () => {
  const { quote } = await pricedScenario();

  const confirmedProposal = createActionProposal({
    proposalId: PROPOSAL_ID,
    caseId: cardholderA.caseId,
    companyId: cardholderA.companyId,
    workflow: 'replace_card',
    action: 'card.replace',
    proposedBy: { kind: 'ai' },
    proposedAt: FIXED_NOW,
    parameters: { ...quote.parameters },
    status: 'confirmed',
    confirmation: {
      contractVersion: '1.0',
      confirmationId: CONFIRMATION_ID,
      proposalId: PROPOSAL_ID,
      parametersDigest: quote.parametersDigest,
      confirmedBy: { actorId: CUSTOMER_ID, kind: 'customer' },
      confirmedAt: FIXED_NOW,
      channel: 'voice',
      materialEffects: [...quote.materialEffects],
    },
  });

  assert.equal(confirmationMatchesProposal(confirmedProposal), true);
  assert.equal(confirmedProposal.parametersDigest, CARD_REPLACEMENT_FIXTURE_QUOTE_DIGEST);

  const repriced = createActionProposal({
    ...confirmedProposal,
    parameters: { ...quote.parameters, feeMinor: quote.parameters.feeMinor + 600 },
  });
  assert.equal(confirmationMatchesProposal(repriced), false, 'the earlier confirmation no longer authorises it');
});

test('the quote and receipt carry no verification secret or full card number', async () => {
  const { connector, quote } = await pricedScenario();
  const executed = await connector.execute(executeRequestFor(quote), executeContextFor(cardholderA));
  if (executed.status !== 'confirmed' || !executed.data) {
    throw new Error('the fixture must confirm the replacement');
  }

  assert.deepEqual(findVerificationSecrets(quote), []);
  assert.deepEqual(findVerificationSecrets(executed.data), []);
  assert.doesNotThrow(() => assertNoVerificationSecrets(quote));
  assert.deepEqual(findVerificationSecrets({ cardNumber: '4242424242424242' }), ['$.cardNumber']);
});

test('the fixture declares a supported contract version', () => {
  assert.equal(assertSupportedContractVersion(CARD_REPLACEMENT_FIXTURE.contractVersion), '1.0');
  assert.throws(() => assertSupportedContractVersion('2.0'), /unsupported contract version/);
});
