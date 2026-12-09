import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';

import { GUARD_DETECTOR_RELEASE } from '@teekirol/shared-types';
import type {
  ActionProposal,
  GuardDecision,
  GuardQuoteBinding,
  GuardSettingsRevision,
} from '@teekirol/shared-types';
import type { EffectGuardScope, EffectQuoteFreshness } from '@teekirol/workflow-engine';

import { createBookingEffectGuard } from '../effect-guard.js';

/**
 * The booking dispatch gate keeps durable, typed evidence.
 *
 * Every call produces one `effect_claim` decision that names the exact rule it decided on, so a
 * refused dispatch is traceable after the fact and a fresh confirmation is a different record
 * from the claim that carried it out. A refusal is appended here, inside the transaction that
 * stops the dispatch; the allow is staged and appended by the execution service once the
 * conditional claim was won. These tests read what the gate writes: no provider is called, no
 * receipt is invented, and the decision is the only evidence the gate produces.
 */

function findRepositoryRoot(): string {
  let directory = __dirname;
  for (let depth = 0; depth < 10; depth += 1) {
    if (existsSync(resolve(directory, 'packages', 'shared-types', 'fixtures', 'v1', 'manifest.json'))) {
      return directory;
    }
    directory = dirname(directory);
  }
  throw new Error(`could not find the repository root above ${__dirname}`);
}

const REPOSITORY_ROOT = findRepositoryRoot();
const fixture = JSON.parse(
  readFileSync(
    resolve(REPOSITORY_ROOT, 'packages/shared-types/fixtures/v1/valid/action-proposal.confirmed-booking.json'),
    'utf8',
  ),
) as ActionProposal;

const NOW = '2026-03-04T02:18:00.000Z';
const OPERATION = 'bbbbbbbb-0000-4000-8000-000000000001';

const binding: GuardQuoteBinding = {
  companyId: fixture.companyId,
  proposalId: fixture.proposalId,
  parametersDigest: fixture.parametersDigest,
  bookingId: '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4051',
  quoteId: '99999999-0000-4000-8000-000000000009',
  serviceId: '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d',
  fromSlot: { date: '2026-03-05', startTime: '09:00' },
  toSlot: { date: '2026-03-06', startTime: '10:00' },
  feeMinor: 1500,
  currency: 'AUD',
  bookingRevision: 4,
  availabilityRevision: 7,
  issuedAt: '2026-03-04T02:00:00.000Z',
  expiresAt: '2026-03-04T02:20:00.000Z',
  recordedAt: '2026-03-04T02:17:00.000Z',
};

const currentQuote = {
  companyId: fixture.companyId,
  bookingId: binding.bookingId,
  quoteId: '99999999-0000-4000-8000-000000000010',
  serviceId: binding.serviceId,
  fromSlot: binding.fromSlot,
  toSlot: binding.toSlot,
  fee: { amountMinor: 1500, currency: 'AUD' },
  available: true,
  changeable: true,
  bookingRevision: binding.bookingRevision,
  availabilityRevision: binding.availabilityRevision,
  issuedAt: '2026-03-04T02:15:00.000Z',
  expiresAt: '2026-03-04T02:25:00.000Z',
};

const settings: GuardSettingsRevision = {
  contractVersion: '1.0',
  companyId: fixture.companyId,
  revision: 3,
  publishedAt: '2026-03-04T01:00:00.000Z',
  publishedBy: { kind: 'operator' },
  previousRevision: 2,
  limits: {},
  pii: [
    { direction: 'inbound', piiClass: 'email', handling: 'redact' },
    { direction: 'inbound', piiClass: 'phone', handling: 'redact' },
    { direction: 'inbound', piiClass: 'postal_address', handling: 'redact' },
    { direction: 'inbound', piiClass: 'person_name', handling: 'redact' },
    { direction: 'outbound', piiClass: 'email', handling: 'redact' },
    { direction: 'outbound', piiClass: 'phone', handling: 'redact' },
    { direction: 'outbound', piiClass: 'postal_address', handling: 'redact' },
    { direction: 'outbound', piiClass: 'person_name', handling: 'redact' },
  ],
  detectorRelease: GUARD_DETECTOR_RELEASE,
};

function scopeWith(options: { readonly stored?: GuardQuoteBinding | null } = {}): EffectGuardScope & {
  readonly appended: GuardDecision[];
} {
  const appended: GuardDecision[] = [];
  return {
    appended,
    readQuoteBinding: async () => (options.stored === undefined ? binding : options.stored),
    readGuardSettings: async () => settings,
    latestGuardDecision: async () => null,
    appendGuardDecision: async (decision) => {
      appended.push(decision);
      return 'appended';
    },
    // The gate under test writes effect claims only; the dispatch-refusal record is covered
    // by its own suite.
    recordDispatchRefusal: async () => ({ kind: 'conflict' as const }),
  };
}

function input(freshness: EffectQuoteFreshness) {
  return {
    companyId: fixture.companyId,
    caseId: fixture.caseId,
    operationId: OPERATION,
    operationKey: 'operation-key-1',
    proposal: fixture,
    actorId: 'aaaaaaaa-0000-4000-8000-000000000001',
    now: NOW,
    freshness,
  } as const;
}

test('an admitted dispatch stages one typed effect decision naming the compared rules', async () => {
  const guard = createBookingEffectGuard({ clock: { now: () => NOW }, tenantLimitMinor: 5000 });
  const scope = scopeWith();

  const verdict = await guard.authorize(input({ kind: 'current', quote: currentQuote }), scope);

  assert.equal(verdict.kind, 'allow');
  if (verdict.kind !== 'allow') return;
  // The allow is the evidence of a *claim*, so the gate stages it and the execution service
  // appends it only once the conditional claim was won: an unwon claim leaves no allow behind.
  assert.equal(scope.appended.length, 0);
  const decision = verdict.pendingDecision;
  // The effect evidence is a dispatch-time decision, not the approval or review that preceded it.
  assert.equal(decision?.stage, 'effect_claim');
  assert.equal(decision?.outcome, 'allow');
  assert.equal(decision?.operationId, OPERATION);
  assert.equal(decision?.settingsRevision, 3);
  assert.equal(decision?.decisionId, verdict.decisionId);
  assert.deepEqual(verdict.conditions, {
    quoteId: currentQuote.quoteId,
    bookingRevision: currentQuote.bookingRevision,
    availabilityRevision: currentQuote.availabilityRevision,
  });
});

test('a refused dispatch records the typed rule that stopped it, and claims nothing', async () => {
  const guard = createBookingEffectGuard({ clock: { now: () => NOW }, tenantLimitMinor: 5000 });
  const scope = scopeWith();

  const verdict = await guard.authorize(
    input({ kind: 'changed', code: 'quote_terms_changed', detail: 'the fee moved' }),
    scope,
  );

  assert.equal(verdict.kind, 're_evaluate');
  if (verdict.kind !== 're_evaluate') return;
  assert.equal(verdict.code, 'quote_changed_before_claim');
  assert.equal(scope.appended.length, 1);
  const [decision] = scope.appended;
  assert.equal(decision?.stage, 'effect_claim');
  assert.equal(decision?.outcome, 'block');
  assert.equal(decision?.winningRule, 'quote_not_authoritative');
  assert.deepEqual(decision?.reasonCodes, ['quote_not_authoritative']);
  assert.equal(decision?.decisionId, verdict.decisionId);
});

test('a stored binding that no longer matches the proposal is refused on its own rule', async () => {
  const guard = createBookingEffectGuard({ clock: { now: () => NOW }, tenantLimitMinor: 5000 });
  const scope = scopeWith({ stored: { ...binding, feeMinor: 2600 } });

  const verdict = await guard.authorize(input({ kind: 'current', quote: currentQuote }), scope);

  assert.equal(verdict.kind, 'block');
  if (verdict.kind !== 'block') return;
  assert.equal(verdict.code, 'quote_fee_mismatch');
  assert.equal(scope.appended.length, 1);
  assert.equal(scope.appended[0]?.outcome, 'block');
  assert.equal(scope.appended[0]?.winningRule, 'quote_fee_mismatch');
});

test('a tenant ceiling below the quoted fee stops the dispatch on the ceiling', async () => {
  const guard = createBookingEffectGuard({ clock: { now: () => NOW }, tenantLimitMinor: 1000 });
  const scope = scopeWith();

  const verdict = await guard.authorize(input({ kind: 'current', quote: currentQuote }), scope);

  assert.equal(verdict.kind, 'block');
  if (verdict.kind !== 'block') return;
  assert.equal(verdict.code, 'fee_above_ceiling');
  assert.equal(scope.appended[0]?.winningRule, 'fee_above_ceiling');
});

test('an unwritable decision ledger refuses the dispatch instead of allowing it', async () => {
  const guard = createBookingEffectGuard({ clock: { now: () => NOW }, tenantLimitMinor: 5000 });
  const scope: EffectGuardScope = {
    readQuoteBinding: async () => binding,
    readGuardSettings: async () => settings,
    latestGuardDecision: async () => null,
    appendGuardDecision: async () => {
      throw new Error('the decision ledger is down');
    },
    recordDispatchRefusal: async () => {
      throw new Error('the decision ledger is down');
    },
  };

  // A refusal is a decision the platform has already taken, so its evidence commits with the
  // transaction that stops the dispatch: a ledger that cannot take the row throws and the
  // caller reports an unavailable dispatch rather than an admitted one.
  await assert.rejects(
    guard.authorize(
      input({ kind: 'changed', code: 'quote_terms_changed', detail: 'the fee moved' }),
      scope,
    ),
  );
});
