import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';

import type { ConnectorContext } from '@teekirol/shared-types';

import { RefundConnector } from '../connector.js';
import {
  parseRefundParameters,
  refundDestinationFingerprint,
  refundParametersDigest,
  type RefundDestination,
  type RefundParameters,
} from '../parameters.js';
import { createSandboxRefundProvider, type SandboxRefundProvider } from '../sandbox.js';

/**
 * Behavioural tests for the refund connector against the sandbox fake.
 *
 * These are fixture and fake results, not provider sandbox evidence: no payments provider
 * has been selected. They pin the properties the workflow depends on — an authoritative
 * balance re-checked at commit, a destination and currency bound to the confirmation, one
 * refund per operation key, and a timeout that is reconciled rather than repeated.
 */

const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
const OTHER_COMPANY = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const CASE = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const PAYMENT = '99999999-0000-4000-8000-000000000001';
const OPERATION_KEY = 'refund.issue-6b6a5f4e-cccccccc';
const CAPTURED_AT = '2026-03-03T22:00:00.000Z';

const clock = { value: '2026-03-04T02:19:00.000Z' };

function originalDestination(): RefundDestination {
  return { kind: 'original_payment_method', maskedInstrument: 'visa-4242' };
}

function parameters(overrides: Partial<RefundParameters> = {}): RefundParameters {
  return {
    paymentId: PAYMENT,
    amountMinor: 48000,
    currency: 'AUD',
    destination: originalDestination(),
    reason: 'service_not_delivered',
    ...overrides,
  };
}

function context(operationKey?: string): ConnectorContext & { operationKey?: string } {
  return {
    companyId: COMPANY,
    caseId: CASE,
    correlationId: 'case-6b6a5f4e-dispatch-1',
    ...(operationKey ? { operationKey } : {}),
  };
}

function harness(options: { readonly settlementEstimate?: boolean } = {}): {
  readonly provider: SandboxRefundProvider;
  readonly connector: RefundConnector;
} {
  clock.value = '2026-03-04T02:19:00.000Z';
  const provider = createSandboxRefundProvider({
    payments: [
      {
        companyId: COMPANY,
        paymentId: PAYMENT,
        captured: { amountMinor: 48000, currency: 'AUD' },
        capturedAt: CAPTURED_AT,
        destination: originalDestination(),
        ...(options.settlementEstimate === false ? {} : { settlementEstimate: { minBusinessDays: 1, maxBusinessDays: 3 } }),
      },
    ],
    now: () => clock.value,
  });
  return { provider, connector: new RefundConnector(provider, { now: () => clock.value }) };
}

async function commit(
  connector: RefundConnector,
  confirmed: RefundParameters,
  operationKey = OPERATION_KEY,
  companyId = COMPANY,
): Promise<Awaited<ReturnType<RefundConnector['execute']>>> {
  return connector.execute(
    { parameters: confirmed, confirmedParametersDigest: refundParametersDigest(confirmed) },
    { ...context(operationKey), companyId, operationKey },
  );
}

function repositoryRoot(): string {
  let directory = __dirname;
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(resolve(directory, 'pnpm-workspace.yaml'))) return directory;
    directory = dirname(directory);
  }
  throw new Error(`could not find the repository root above ${__dirname}`);
}

function sharedFixture(name: string): unknown {
  const path = resolve(repositoryRoot(), 'packages/shared-types/fixtures/v1', name);
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

type RefundSnapshot = {
  readonly proposal: { readonly parameters: unknown; readonly parametersDigest: string };
  readonly decision: { readonly parametersDigest: string };
  readonly approval: { readonly parametersDigest: string };
  readonly operations: readonly [
    { readonly connector: { readonly connectorId: string; readonly idempotentWrite: boolean; readonly lookupSupported: boolean } },
  ];
};

test('reads the authoritative transaction, destination and refundable balance', async () => {
  const { connector } = harness();
  const result = await connector.read({ paymentId: PAYMENT }, context());
  assert.ok(result.status === 'ok');

  assert.deepEqual(result.data.captured, { amountMinor: 48000, currency: 'AUD' });
  assert.equal(result.data.capturedAt, CAPTURED_AT);
  assert.deepEqual(result.data.refunded, { amountMinor: 0, currency: 'AUD' });
  assert.deepEqual(result.data.refundable, { amountMinor: 48000, currency: 'AUD' });
  assert.equal(result.data.destination.kind, 'original_payment_method');
  assert.equal(result.data.destination.maskedInstrument, 'visa-4242');
  assert.equal(result.data.destination.fingerprint, refundDestinationFingerprint(originalDestination()));
  assert.equal(result.data.balanceVersion, 1);
  assert.deepEqual(result.data.settlementEstimate, { minBusinessDays: 1, maxBusinessDays: 3 });
  assert.equal(result.observedAt, clock.value);
});

test('a payment from another company is not visible', async () => {
  const { connector } = harness();
  const read = await connector.read({ paymentId: PAYMENT }, { ...context(), companyId: OTHER_COMPANY });
  assert.ok(read.status === 'failed');
  assert.equal(read.error.code, 'payment_not_found');

  const submitted = await commit(connector, parameters(), OPERATION_KEY, OTHER_COMPANY);
  assert.ok(submitted.status === 'rejected');
  assert.equal(submitted.error.code, 'unknown_transaction');
});

test('the confirmed parameters are the ones published in the shared refund fixture', () => {
  const snapshot = sharedFixture('valid/case-snapshot.refund-awaiting-approval.json') as RefundSnapshot;
  const parsed = parseRefundParameters(snapshot.proposal.parameters);
  assert.ok(parsed.ok);
  assert.equal(refundParametersDigest(parsed.parameters), snapshot.proposal.parametersDigest);

  const invalid = sharedFixture('invalid/case-snapshot.changed-refund-amount.json') as RefundSnapshot;
  const changed = parseRefundParameters(invalid.proposal.parameters);
  assert.ok(changed.ok);
  assert.equal(refundParametersDigest(changed.parameters), invalid.decision.parametersDigest);
  assert.notEqual(refundParametersDigest(changed.parameters), invalid.approval.parametersDigest);
});

test('the connector declares the guarantees recorded on the shared refund operation', () => {
  const { connector } = harness();
  const snapshot = sharedFixture('valid/case-snapshot.refund-awaiting-approval.json') as RefundSnapshot;
  assert.deepEqual({ ...connector.guarantees }, snapshot.operations[0].connector);
});

test('submits once, reports submission, and only reports settlement after reading it', async () => {
  const { connector, provider } = harness();
  const result = await commit(connector, parameters());
  assert.ok(result.status === 'confirmed');
  assert.ok(result.data);
  assert.equal(result.data.state, 'submitted');
  assert.equal(result.data.processorStatus, 'pending');
  assert.deepEqual(result.data.amount, { amountMinor: 48000, currency: 'AUD' });
  assert.deepEqual(result.data.remainingRefundable, { amountMinor: 0, currency: 'AUD' });
  assert.match(result.externalReference, /^RF-[0-9]+$/);

  const refunds = provider.control.refundsFor(COMPANY, PAYMENT);
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].state, 'submitted');
  assert.equal(refunds[0].refundReference, result.externalReference);

  const pending = await connector.readSettlement(result.externalReference, context());
  assert.ok(pending.status === 'ok');
  assert.equal(pending.data.state, 'submitted');
  assert.equal(pending.data.settledAt, undefined);
});

test('repeating the same operation key returns the same refund instead of paying twice', async () => {
  const { connector, provider } = harness();
  const first = await commit(connector, parameters());
  assert.ok(first.status === 'confirmed');

  const second = await commit(connector, parameters());
  assert.ok(second.status === 'confirmed');
  assert.equal(second.externalReference, first.externalReference);

  assert.equal(provider.control.refundsFor(COMPANY, PAYMENT).length, 1);
  assert.equal(provider.control.submissionAttempts().length, 2);
  assert.deepEqual(provider.control.refundableFor(COMPANY, PAYMENT), { amountMinor: 0, currency: 'AUD' });
});

test('rejects a refund whose refundable balance changed after the quote', async () => {
  const { connector, provider } = harness();
  const quoted = await connector.read({ paymentId: PAYMENT }, context());
  assert.ok(quoted.status === 'ok');
  assert.deepEqual(quoted.data.refundable, { amountMinor: 48000, currency: 'AUD' });

  provider.control.applyExternalRefund({ companyId: COMPANY, paymentId: PAYMENT, amountMinor: 20000 });

  const refused = await commit(connector, parameters());
  assert.ok(refused.status === 'rejected');
  assert.equal(refused.error.code, 'insufficient_refundable_balance');
  assert.equal(provider.control.refundsFor(COMPANY, PAYMENT).length, 1);
  assert.deepEqual(provider.control.refundableFor(COMPANY, PAYMENT), { amountMinor: 28000, currency: 'AUD' });

  const remaining = await commit(connector, parameters({ amountMinor: 28000 }), 'refund.issue-6b6a5f4e-cccccccd');
  assert.ok(remaining.status === 'confirmed');
  assert.deepEqual(provider.control.refundableFor(COMPANY, PAYMENT), { amountMinor: 0, currency: 'AUD' });
});

test('rejects a destination that is not the original transaction destination', async () => {
  const { connector, provider } = harness();
  const toBankAccount = parameters({
    destination: { kind: 'bank_account', maskedInstrument: 'au-account-5678' },
  });
  const result = await commit(connector, toBankAccount);
  assert.ok(result.status === 'rejected');
  assert.equal(result.error.code, 'destination_mismatch');
  assert.equal(provider.control.refundsFor(COMPANY, PAYMENT).length, 0);
  assert.deepEqual(provider.control.refundableFor(COMPANY, PAYMENT), { amountMinor: 48000, currency: 'AUD' });
});

test('rejects a commit when the original destination changed after confirmation', async () => {
  const { connector, provider } = harness();
  provider.control.changeDestination(COMPANY, PAYMENT, {
    kind: 'original_payment_method',
    maskedInstrument: 'mastercard-4444',
  });

  const reread = await connector.read({ paymentId: PAYMENT }, context());
  assert.ok(reread.status === 'ok');
  assert.equal(reread.data.destination.maskedInstrument, 'mastercard-4444');

  const result = await commit(connector, parameters());
  assert.ok(result.status === 'rejected');
  assert.equal(result.error.code, 'destination_mismatch');
  assert.equal(provider.control.refundsFor(COMPANY, PAYMENT).length, 0);
});

test('rejects a currency that does not match the original transaction', async () => {
  const { connector, provider } = harness();
  const result = await commit(connector, parameters({ currency: 'USD' }));
  assert.ok(result.status === 'rejected');
  assert.equal(result.error.code, 'currency_mismatch');
  assert.equal(provider.control.refundsFor(COMPANY, PAYMENT).length, 0);
});

test('a timeout after the write is unknown, then reconciled by lookup without a second refund', async () => {
  const { connector, provider } = harness();
  provider.control.failNextSubmission({ kind: 'timeout_after_apply' });

  const timedOut = await commit(connector, parameters());
  assert.ok(timedOut.status === 'unknown');
  assert.equal(timedOut.reason, 'timeout');
  assert.equal(provider.control.refundsFor(COMPANY, PAYMENT).length, 1);

  const lookup = await connector.lookupByOperationKey(OPERATION_KEY, context());
  assert.ok(lookup.status === 'found');
  assert.equal(lookup.lookup.found, true);
  assert.equal(lookup.lookup.status, 'confirmed');
  assert.match(String(lookup.lookup.externalReference), /^RF-[0-9]+$/);

  const replay = await commit(connector, parameters());
  assert.ok(replay.status === 'confirmed');
  assert.equal(replay.externalReference, lookup.lookup.externalReference);
  assert.equal(provider.control.refundsFor(COMPANY, PAYMENT).length, 1);
});

test('a timeout before the write leaves nothing behind and lookup says so', async () => {
  const { connector, provider } = harness();
  provider.control.failNextSubmission({ kind: 'timeout_before_apply' });

  const timedOut = await commit(connector, parameters());
  assert.ok(timedOut.status === 'unknown');
  assert.equal(timedOut.reason, 'timeout');
  assert.equal(provider.control.refundsFor(COMPANY, PAYMENT).length, 0);

  const lookup = await connector.lookupByOperationKey(OPERATION_KEY, context());
  assert.ok(lookup.status === 'not_found');

  const unknownKey = await connector.lookupByOperationKey('refund.issue-6b6a5f4e-ffffffff', context());
  assert.ok(unknownKey.status === 'not_found');
});

test('a transport failure is unknown, not a rejection', async () => {
  const provider = createSandboxRefundProvider({
    payments: [
      {
        companyId: COMPANY,
        paymentId: PAYMENT,
        captured: { amountMinor: 48000, currency: 'AUD' },
        capturedAt: CAPTURED_AT,
        destination: originalDestination(),
      },
    ],
    now: () => clock.value,
  });
  provider.control.failNextSubmission({ kind: 'transport_error' });
  const transportConnector = new RefundConnector(provider, { now: () => clock.value });

  const result = await commit(transportConnector, parameters());
  assert.ok(result.status === 'unknown');
  assert.equal(result.reason, 'transport');
  assert.equal(provider.control.refundsFor(COMPANY, PAYMENT).length, 1);

  const lookup = await transportConnector.lookupByOperationKey(OPERATION_KEY, context());
  assert.ok(lookup.status === 'found');
  assert.equal(lookup.lookup.status, 'confirmed');
  assert.equal(provider.control.refundsFor(COMPANY, PAYMENT).length, 1);
});

test('a declined refund is rejected, carries no reference and is remembered for lookup', async () => {
  const { connector, provider } = harness();
  provider.control.failNextSubmission({
    kind: 'declined',
    code: 'refund_declined',
    detail: 'the processor declined the refund',
  });

  const result = await commit(connector, parameters());
  assert.ok(result.status === 'rejected');
  assert.equal(result.error.code, 'refund_declined');
  assert.equal(provider.control.refundsFor(COMPANY, PAYMENT).length, 0);

  const lookup = await connector.lookupByOperationKey(OPERATION_KEY, context());
  assert.ok(lookup.status === 'found');
  assert.equal(lookup.lookup.status, 'rejected');
  assert.equal(lookup.lookup.externalReference, undefined);
});

test('refuses a submission whose parameters were changed after confirmation', async () => {
  const { connector, provider } = harness();
  const altered = parameters({ amountMinor: 100 });
  const result = await connector.execute(
    { parameters: altered, confirmedParametersDigest: refundParametersDigest(parameters()) },
    { ...context(OPERATION_KEY), operationKey: OPERATION_KEY },
  );
  assert.ok(result.status === 'rejected');
  assert.equal(result.error.code, 'parameters_mismatch');
  assert.equal(provider.control.submissionAttempts().length, 0);

  const unbound = await connector.execute(
    { parameters: parameters(), confirmedParametersDigest: '' },
    { ...context(OPERATION_KEY), operationKey: OPERATION_KEY },
  );
  assert.ok(unbound.status === 'rejected');
  assert.equal(unbound.error.code, 'invalid_request');
  assert.equal(provider.control.submissionAttempts().length, 0);
});

test('refuses malformed parameters before the provider is called', async () => {
  const { connector, provider } = harness();
  const malformed: readonly unknown[] = [
    parameters({ amountMinor: 0 }),
    parameters({ currency: 'aud' }),
    parameters({ reason: '' }),
    { ...parameters(), extra: 'field' },
    { paymentId: PAYMENT, amountMinor: 48000, currency: 'AUD', reason: 'service_not_delivered' },
    parameters({ destination: { kind: 'original_payment_method', maskedInstrument: '4242424242424242' } }),
    {
      ...parameters(),
      destination: { kind: 'original_payment_method', maskedInstrument: 'visa-4242', pan: '4242424242424242' },
    },
  ];

  for (const value of malformed) {
    const result = await connector.execute(
      { parameters: value as RefundParameters, confirmedParametersDigest: refundParametersDigest(parameters()) },
      { ...context(OPERATION_KEY), operationKey: OPERATION_KEY },
    );
    assert.ok(result.status === 'rejected');
    assert.equal(result.error.code, 'validation_failed');
  }
  assert.equal(provider.control.submissionAttempts().length, 0);
  assert.equal(provider.control.refundsFor(COMPANY, PAYMENT).length, 0);
});

test('two confirmations on different channels cannot both spend the balance', async () => {
  const { connector, provider } = harness();
  const [first, second] = await Promise.all([
    commit(connector, parameters(), 'refund.issue-6b6a5f4e-aaaaaaa1'),
    commit(connector, parameters(), 'refund.issue-6b6a5f4e-aaaaaaa2'),
  ]);

  const statuses = [first.status, second.status].sort();
  assert.deepEqual(statuses, ['confirmed', 'rejected']);
  const rejectedResult = first.status === 'rejected' ? first : second;
  assert.ok(rejectedResult.status === 'rejected');
  assert.equal(rejectedResult.error.code, 'insufficient_refundable_balance');
  assert.equal(provider.control.refundsFor(COMPANY, PAYMENT).length, 1);
});

test('the same confirmation delivered twice at once yields one refund', async () => {
  const { connector, provider } = harness();
  const [first, second] = await Promise.all([commit(connector, parameters()), commit(connector, parameters())]);
  assert.ok(first.status === 'confirmed');
  assert.ok(second.status === 'confirmed');
  assert.equal(first.externalReference, second.externalReference);
  assert.equal(provider.control.refundsFor(COMPANY, PAYMENT).length, 1);
});

test('a settled refund is reported as settled, and a failed one returns the balance', async () => {
  const { connector, provider } = harness();
  const submitted = await commit(connector, parameters());
  assert.ok(submitted.status === 'confirmed');

  provider.control.settle(submitted.externalReference, { settledAt: '2026-03-06T00:00:00.000Z' });
  const settled = await connector.readSettlement(submitted.externalReference, context());
  assert.ok(settled.status === 'ok');
  assert.equal(settled.data.state, 'settled');
  assert.equal(settled.data.settledAt, '2026-03-06T00:00:00.000Z');

  const lookup = await connector.lookupByOperationKey(OPERATION_KEY, context());
  assert.ok(lookup.status === 'found');
  assert.equal(lookup.lookup.status, 'confirmed');

  const failed = await commit(connector, parameters({ amountMinor: 1000 }), 'refund.issue-6b6a5f4e-bbbbbbb1');
  assert.ok(failed.status === 'rejected');
  assert.equal(failed.error.code, 'insufficient_refundable_balance');

  provider.control.fail(submitted.externalReference, {
    code: 'processor_reversed',
    detail: 'the processor reversed the refund',
  });
  const afterFailure = await connector.readSettlement(submitted.externalReference, context());
  assert.ok(afterFailure.status === 'ok');
  assert.equal(afterFailure.data.state, 'failed');
  assert.deepEqual(afterFailure.data.failure, {
    code: 'processor_reversed',
    detail: 'the processor reversed the refund',
  });
  assert.deepEqual(provider.control.refundableFor(COMPANY, PAYMENT), { amountMinor: 48000, currency: 'AUD' });
});

test('reading an unknown refund reference fails without inventing a state', async () => {
  const { connector } = harness();
  const result = await connector.readSettlement('RF-000001', context());
  assert.ok(result.status === 'failed');
  assert.equal(result.error.code, 'refund_not_found');
});

test('no settlement estimate is reported when the provider supplies none', async () => {
  const { connector } = harness({ settlementEstimate: false });
  const result = await connector.read({ paymentId: PAYMENT }, context());
  assert.ok(result.status === 'ok');
  assert.equal('settlementEstimate' in result.data, false);

  const submitted = await commit(connector, parameters());
  assert.ok(submitted.status === 'confirmed');
  assert.ok(submitted.data);
  assert.equal('settlementEstimate' in submitted.data, false);
});
