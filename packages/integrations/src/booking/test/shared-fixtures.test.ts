import assert from 'node:assert/strict';
import test from 'node:test';

import { parametersDigest } from '@teekirol/shared-types';
import type { ConnectorRequest } from '@teekirol/shared-types';

import {
  changeRequestFromConnectorRequest,
  createBookingConnector,
  lookupOperationKeyFromConnectorRequest,
  readRequestFromConnectorRequest,
} from '../connector.js';
import { bookingChangeParametersSchema } from '../models.js';
import {
  PILOT_BOOKING,
  createPilotBookingProvider,
  pilotChangeParameters,
  pilotParametersDigest,
} from '../pilot-fixture.js';
import {
  fixedClock,
  loadSharedFixture,
  pilotContext,
  requireConfirmed,
  requireFoundLookup,
} from './support/harness.js';

/**
 * Cross-assignment evidence: the shared contracts published by assignment A are consumed
 * here, not copied. If these tests fail, the connector has diverged from the contract the
 * rest of the concierge uses.
 */

function sharedExecuteRequest(): ConnectorRequest {
  return loadSharedFixture('valid/connector-request.execute-booking.json') as ConnectorRequest;
}

test("the shared booking change fixture is exactly the change this connector confirms", () => {
  const shared = sharedExecuteRequest();
  const parameters = bookingChangeParametersSchema.parse(shared.payload);

  assert.equal(parametersDigest(parameters), shared.parametersDigest);
  assert.deepEqual(parameters, pilotChangeParameters());
  assert.equal(pilotParametersDigest(), shared.parametersDigest);
  assert.equal(shared.operationKey, PILOT_BOOKING.operationKey);
  assert.equal(shared.companyId, PILOT_BOOKING.companyId);
  assert.equal(shared.caseId, PILOT_BOOKING.caseId);
});

test("the shared confirmed proposal and its confirmation bind the same parameters", () => {
  const proposal = loadSharedFixture('valid/action-proposal.confirmed-booking.json') as {
    parameters: unknown;
    parametersDigest: string;
    confirmation?: { parametersDigest: string; proposalId: string };
    proposalId: string;
  };

  assert.equal(parametersDigest(proposal.parameters), proposal.parametersDigest);
  assert.equal(proposal.confirmation?.parametersDigest, proposal.parametersDigest);
  assert.equal(proposal.confirmation?.proposalId, proposal.proposalId);
  assert.deepEqual(bookingChangeParametersSchema.parse(proposal.parameters), pilotChangeParameters());
});

test('replaying the shared execute request through the connector confirms one change', async () => {
  const shared = sharedExecuteRequest();
  const provider = createPilotBookingProvider({ clock: fixedClock });
  const connector = createBookingConnector(provider, { clock: fixedClock });

  const request = changeRequestFromConnectorRequest(shared);
  const context = {
    companyId: shared.companyId,
    caseId: shared.caseId,
    correlationId: shared.correlationId,
    operationKey: shared.operationKey as string,
  };
  const applied = requireConfirmed(await connector.execute(request, context));

  assert.match(applied.externalReference, /^BK-[0-9]+$/);
  assert.deepEqual(applied.toSlot, PILOT_BOOKING.toSlot);
  assert.deepEqual(applied.fee, { amountMinor: 1500, currency: 'AUD' });

  const lookupRequest = loadSharedFixture(
    'valid/connector-request.lookup-booking.json',
  ) as ConnectorRequest;
  const lookup = requireFoundLookup(
    await connector.lookupByOperationKey(lookupOperationKeyFromConnectorRequest(lookupRequest), context),
  );
  assert.equal(lookup.status, 'confirmed');
  assert.equal(lookup.externalReference, applied.externalReference);
});

test('the shared lookup request maps onto the same operation key', () => {
  const shared = loadSharedFixture('valid/connector-request.lookup-booking.json') as ConnectorRequest;
  assert.equal(lookupOperationKeyFromConnectorRequest(shared), PILOT_BOOKING.operationKey);
});

test('the shared read example is refused with guidance because availability is a separate read', () => {
  const shared = loadSharedFixture('valid/connector-request.read-booking.json') as ConnectorRequest;

  assert.throws(() => readRequestFromConnectorRequest(shared), /availability is a separate read/);

  const withoutFlag = {
    ...shared,
    payload: { bookingId: PILOT_BOOKING.bookingId },
  } as ConnectorRequest;
  assert.deepEqual(readRequestFromConnectorRequest(withoutFlag), {
    kind: 'booking',
    bookingId: PILOT_BOOKING.bookingId,
  });
});

test('the connector consumes the shared company context without contacting a backend', async () => {
  const connector = createBookingConnector(createPilotBookingProvider({ clock: fixedClock }), {
    clock: fixedClock,
  });
  const shared = sharedExecuteRequest();
  const request = changeRequestFromConnectorRequest(shared);

  // The digest is checked against the parameters, not trusted from the envelope.
  const tampered = { ...request, parametersDigest: parametersDigest({ ...request.parameters, feeMinor: 1 }) };
  const result = await connector.execute(tampered, {
    companyId: shared.companyId,
    caseId: shared.caseId,
    correlationId: shared.correlationId,
    operationKey: shared.operationKey as string,
  });
  assert.equal(result.status, 'rejected');
  assert.equal(pilotContext().companyId, shared.companyId);
});
