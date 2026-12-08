import assert from 'node:assert/strict';
import test from 'node:test';

import { connectorRequestSchema, connectorResponseSchema, type ConnectorResponse } from '@teekirol/shared-types';

import { RefundConnector } from '../connector.js';
import { refundParametersDigest, type RefundDestination, type RefundParameters } from '../parameters.js';
import { createSandboxRefundProvider } from '../sandbox.js';
import { handleRefundConnectorRequest } from '../wire.js';

/**
 * Wire-level tests: the same connector answered through the shared
 * `connector-request` / `connector-response` documents, so a future transport (or the AI
 * service) cannot see a shape the shared-types assignment did not publish.
 */

const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
const CASE = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const PAYMENT = '99999999-0000-4000-8000-000000000001';
const OPERATION_KEY = 'refund.issue-6b6a5f4e-cccccccc';
const OBSERVED_AT = '2026-03-04T02:19:00.000Z';

function destination(): RefundDestination {
  return { kind: 'original_payment_method', maskedInstrument: 'visa-4242' };
}

function parameters(): RefundParameters {
  return {
    paymentId: PAYMENT,
    amountMinor: 48000,
    currency: 'AUD',
    destination: destination(),
    reason: 'service_not_delivered',
  };
}

function connector(): RefundConnector {
  const provider = createSandboxRefundProvider({
    payments: [
      {
        companyId: COMPANY,
        paymentId: PAYMENT,
        captured: { amountMinor: 48000, currency: 'AUD' },
        capturedAt: '2026-03-03T22:00:00.000Z',
        destination: destination(),
      },
    ],
    now: () => OBSERVED_AT,
  });
  return new RefundConnector(provider, { now: () => OBSERVED_AT });
}

function request(overrides: Record<string, unknown> = {}): unknown {
  return {
    contractVersion: '1.0',
    invocationId: '55555555-0000-4000-8000-000000000002',
    connectorId: 'payments-sandbox',
    operation: 'execute',
    companyId: COMPANY,
    caseId: CASE,
    action: 'refund.issue',
    operationId: 'ffffffff-0000-4000-8000-000000000011',
    operationKey: OPERATION_KEY,
    parametersDigest: refundParametersDigest(parameters()),
    requestedAt: OBSERVED_AT,
    correlationId: 'case-6b6a5f4e-dispatch-1',
    payload: { parameters: parameters() },
    ...overrides,
  };
}

function published(response: ConnectorResponse): ConnectorResponse {
  return connectorResponseSchema.parse(response);
}

test('a confirmed submission answers with a reference the contract accepts', async () => {
  const response = published(await handleRefundConnectorRequest(connector(), request()));
  assert.equal(response.operation, 'execute');
  assert.equal(response.status, 'ok');
  assert.match(String(response.externalReference), /^RF-[0-9]+$/);
  assert.ok(response.data);
  assert.equal(response.data.state, 'submitted');
  assert.equal(response.error, undefined);
});

test('an unknown outcome stays unknown over the wire and carries no reference', async () => {
  const provider = createSandboxRefundProvider({
    payments: [
      {
        companyId: COMPANY,
        paymentId: PAYMENT,
        captured: { amountMinor: 48000, currency: 'AUD' },
        capturedAt: '2026-03-03T22:00:00.000Z',
        destination: destination(),
      },
    ],
    now: () => OBSERVED_AT,
  });
  provider.control.failNextSubmission({ kind: 'timeout_after_apply' });
  const response = published(
    await handleRefundConnectorRequest(new RefundConnector(provider, { now: () => OBSERVED_AT }), request()),
  );
  assert.equal(response.status, 'unknown');
  assert.equal(response.externalReference, undefined);
  assert.equal(response.data, undefined);
});

test('a read request returns the authoritative balance document', async () => {
  const response = published(
    await handleRefundConnectorRequest(
      connector(),
      request({ operation: 'read', payload: { paymentId: PAYMENT }, operationKey: undefined, action: undefined }),
    ),
  );
  assert.equal(response.status, 'ok');
  assert.ok(response.data);
  assert.equal(response.data.paymentId, PAYMENT);
  assert.deepEqual(response.data.refundable, { amountMinor: 48000, currency: 'AUD' });
});

test('a lookup for an unknown operation answers as a failure without a reference', async () => {
  const response = published(
    await handleRefundConnectorRequest(
      connector(),
      request({ operation: 'lookup', payload: {}, parametersDigest: undefined, action: undefined }),
    ),
  );
  assert.equal(response.status, 'failed');
  assert.equal(response.error?.code, 'operation_not_found');
  assert.equal(response.lookup, undefined);
});

test('an execute request without an operation key is rejected by the connector', async () => {
  const response = published(
    await handleRefundConnectorRequest(connector(), request({ operationKey: undefined })),
  );
  assert.equal(response.status, 'rejected');
  assert.equal(response.error?.code, 'invalid_request');

  const unbound = published(
    await handleRefundConnectorRequest(connector(), request({ parametersDigest: undefined })),
  );
  assert.equal(unbound.status, 'rejected');
  assert.equal(unbound.error?.code, 'invalid_request');
});

test('a document outside the published contract is refused before dispatch', async () => {
  const broken: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(request() as Record<string, unknown>)) {
    if (field !== 'correlationId') broken[field] = value;
  }
  assert.throws(() => connectorRequestSchema.parse(broken));

  let threw = false;
  try {
    await handleRefundConnectorRequest(connector(), broken);
  } catch {
    threw = true;
  }
  assert.equal(threw, true);
});
