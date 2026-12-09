import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  CHANNELS,
  KNOWN_HANDOFF_REASONS,
  WORKFLOWS,
  LedgerError,
  isVerifiedResolution,
  measureLedger,
  renderReportMarkdown,
  validateRecord,
} from './lib/measurement.mjs';

const fixtureUrl = new URL('./fixtures/ledger-synthetic.json', import.meta.url);
const fixture = JSON.parse(readFileSync(fixtureUrl, 'utf8'));
const records = fixture.records;

/** @param {Record<string, unknown>} overrides */
function record(overrides) {
  return {
    caseId: 'case_test',
    companyId: 'company_acme',
    workflow: 'booking_update',
    originChannel: 'web_chat',
    channelsTouched: ['web_chat'],
    firstContactAt: '2026-02-02T09:00:00.000Z',
    inScope: true,
    outcome: 'confirmed',
    verifiedAt: '2026-02-02T09:05:00.000Z',
    operation: { status: 'confirmed', externalRef: 'bk_1' },
    handoffReason: null,
    repeatContacts: 0,
    duplicateWrites: 0,
    unauthorizedAttempts: 0,
    ...overrides,
  };
}

test('the synthetic fixture is labelled as non-evidence', () => {
  assert.match(fixture.warning, /not provider evidence/i);
  assert.match(fixture.warning, /no acceptance gate may be marked verified/i);
  assert.equal(records.length, 14);
  assert.deepEqual(
    records.filter((/** @type {{ inScope: boolean }} */ r) => !r.inScope).length,
    2,
    'the fixture keeps two out-of-scope rows so exclusion is exercised',
  );
});

test('fixture handoff reasons stay inside the documented seed set', () => {
  const reasons = records
    .map((/** @type {{ handoffReason: string | null }} */ record) => record.handoffReason)
    .filter((/** @type {string | null} */ reason) => reason !== null);

  assert.ok(reasons.length >= 3, 'the fixture exercises several handoff reasons');
  for (const reason of reasons) {
    assert.ok(
      KNOWN_HANDOFF_REASONS.includes(reason),
      `handoff reason "${reason}" is one the product brief names`,
    );
  }
});

test('denominator includes failed, handed off, and pending requests', () => {
  const report = measureLedger(records);

  assert.equal(report.totals.inScope, 12);
  assert.equal(report.totals.outOfScope, 2);
  assert.equal(report.totals.verifiedResolutionRate.denominator, 12);
  assert.ok(
    report.totals.verifiedResolutionRate.denominator >
      report.totals.verifiedResolutionRate.numerator,
    'failures and handoffs stay in the denominator',
  );
  assert.equal(report.totals.unresolved, 7);
  assert.equal(report.totals.failed, 2);
  assert.equal(report.totals.submittedPending, 1);
  assert.deepEqual(report.totals.outcomes, {
    confirmed: 5,
    submitted_pending: 1,
    pending_review: 1,
    failed: 2,
    open: 3,
  });
  assert.equal(report.handoffs.cases, 3, 'handed-off cases remain in scope');

  const groupDenominators = Object.values(report.byWorkflow).reduce(
    (sum, bucket) => sum + bucket.verifiedResolutionRate.denominator,
    0,
  );
  assert.equal(groupDenominators, 12, 'workflow denominators sum to the full denominator');
});

test('a pending operation is excluded from resolved counts', () => {
  const pending = record({
    caseId: 'case_pending',
    outcome: 'confirmed',
    verifiedAt: '2026-02-02T09:05:00.000Z',
    operation: { status: 'pending', externalRef: 'bk_2' },
  });
  const unknown = record({
    caseId: 'case_unknown',
    outcome: 'pending_review',
    verifiedAt: null,
    operation: { status: 'unknown', externalRef: 'bk_3' },
  });
  const confirmed = record({ caseId: 'case_confirmed' });

  assert.equal(isVerifiedResolution(pending), false);
  assert.equal(isVerifiedResolution(unknown), false);

  const report = measureLedger([pending, unknown, confirmed]);
  assert.equal(report.totals.verifiedResolutionRate.numerator, 1);
  assert.equal(report.totals.verifiedResolutionRate.denominator, 3);
  assert.equal(report.totals.verifiedResolutionRate.rate, 0.3333);
  assert.equal(report.dataQuality.pendingOperations, 2);
  assert.deepEqual(report.dataQuality.inconsistentEvidence, ['case_pending']);
  assert.equal(report.totals.unresolved, 2);
});

test('a resumed multi-channel case is counted once and attributed to its origin channel', () => {
  const resumed = record({
    caseId: 'case_resumed',
    originChannel: 'web_chat',
    channelsTouched: ['web_chat', 'sms'],
  });
  const report = measureLedger([resumed]);

  assert.equal(report.totals.verifiedResolutionRate.denominator, 1);
  assert.equal(report.totals.verifiedResolutionRate.numerator, 1);
  assert.equal(report.byChannel.web_chat.verifiedResolutionRate.numerator, 1);
  assert.equal(report.byChannel.sms.verifiedResolutionRate.denominator, 0);
  assert.equal(report.byChannel.sms.verifiedResolutionRate.rate, null);

  const fixtureReport = measureLedger(records);
  assert.equal(fixtureReport.byChannel.email.cases, 2);
  assert.equal(
    Object.values(fixtureReport.byChannel).reduce((sum, bucket) => sum + bucket.cases, 0),
    12,
    'a case touching two channels is not counted in both',
  );
  assert.equal(fixtureReport.byChannel.sms.cases, 3);
  assert.equal(fixtureReport.byChannel.whatsapp.cases, 1);
});

test('verified resolution rate is broken down by workflow and channel', () => {
  const report = measureLedger(records);

  assert.deepEqual(Object.keys(report.byWorkflow).sort(), [...WORKFLOWS].sort());
  assert.deepEqual(Object.keys(report.byChannel).sort(), [...CHANNELS].sort());

  assert.deepEqual(report.byWorkflow.booking_update.verifiedResolutionRate, {
    numerator: 4,
    denominator: 5,
    rate: 0.8,
  });
  assert.deepEqual(report.byWorkflow.refund.verifiedResolutionRate, {
    numerator: 0,
    denominator: 4,
    rate: 0,
  });
  assert.deepEqual(report.byWorkflow.card_replacement.verifiedResolutionRate, {
    numerator: 0,
    denominator: 2,
    rate: 0,
  });
  assert.deepEqual(report.byWorkflow.identity_verification.verifiedResolutionRate, {
    numerator: 1,
    denominator: 1,
    rate: 1,
  });

  assert.deepEqual(report.byChannel.web_chat.verifiedResolutionRate, {
    numerator: 2,
    denominator: 4,
    rate: 0.5,
  });
  assert.deepEqual(report.byChannel.sms.verifiedResolutionRate, {
    numerator: 1,
    denominator: 3,
    rate: 0.3333,
  });
  assert.deepEqual(report.byChannel.whatsapp.verifiedResolutionRate, {
    numerator: 0,
    denominator: 1,
    rate: 0,
  });

  assert.equal(
    Object.values(report.byWorkflow).reduce((sum, b) => sum + b.verifiedResolutionRate.numerator, 0),
    report.totals.verifiedResolutionRate.numerator,
  );
  assert.equal(report.totals.verifiedResolutionRate.rate, 0.4167);

  assert.deepEqual(report.matrix.booking_update.sms, { numerator: 1, denominator: 1, rate: 1 });
  assert.deepEqual(report.matrix.refund.web_chat, { numerator: 0, denominator: 1, rate: 0 });
  assert.deepEqual(report.matrix.refund.whatsapp, { numerator: 0, denominator: 0, rate: null });
});

test('time to resolution is computed only from resolved cases', () => {
  const report = measureLedger(records);

  assert.equal(report.timeToResolution.sampleSize, 5);
  assert.equal(report.timeToResolution.meanSeconds, 432);
  assert.equal(report.timeToResolution.medianSeconds, 300);
  assert.equal(report.timeToResolution.p90Seconds, 900);

  const unresolvedWithContact = record({
    caseId: 'case_open_long',
    outcome: 'open',
    verifiedAt: null,
    operation: { status: 'none', externalRef: null },
    firstContactAt: '2026-02-01T00:00:00.000Z',
  });
  const single = measureLedger([unresolvedWithContact]);
  assert.equal(single.timeToResolution.sampleSize, 0);
  assert.equal(single.timeToResolution.meanSeconds, null);
  assert.equal(single.timeToResolution.medianSeconds, null);
});

test('repeat contact for the same issue is counted per case', () => {
  const report = measureLedger(records);

  assert.equal(report.repeatContacts.totalContacts, 2);
  assert.equal(report.repeatContacts.cases, 1);
  assert.equal(report.repeatContacts.rate, 0.0833);
  assert.equal(
    report.totals.verifiedResolutionRate.denominator,
    12,
    'repeat contact does not add a denominator row',
  );
});

test('handoff reasons are counted without removing the case from the denominator', () => {
  const report = measureLedger(records);

  assert.equal(report.handoffs.cases, 3);
  assert.equal(report.handoffs.rate, 0.25);
  assert.deepEqual(report.handoffs.byReason, {
    uncertain_transaction: 1,
    customer_requested: 1,
    unresolved_identity: 1,
  });
  assert.equal(report.totals.verifiedResolutionRate.denominator, 12);
  assert.equal(
    report.byWorkflow.refund.verifiedResolutionRate.denominator,
    4,
    'the uncertain refund case keeps its workflow denominator row',
  );
  assert.equal(
    report.byChannel.web_chat.cases,
    4,
    'a handed-off case is still counted against its channel',
  );
});

test('duplicate writes and unauthorized actions are counted per case', () => {
  const report = measureLedger(records);

  assert.deepEqual(report.duplicateWrites, { total: 1, casesAffected: 1 });
  assert.deepEqual(report.unauthorizedActions, { total: 1, casesAffected: 1 });

  const twoDuplicates = record({ caseId: 'case_two_duplicates', duplicateWrites: 2 });
  assert.deepEqual(measureLedger([twoDuplicates]).duplicateWrites, { total: 2, casesAffected: 1 });
});

test('out-of-scope requests are excluded from the denominator', () => {
  const report = measureLedger(records);

  assert.equal(report.totals.inScope, 12);
  assert.equal(report.totals.outOfScope, 2);
  assert.equal(report.totals.records, 14);
  assert.equal(report.totals.verifiedResolutionRate.denominator, 12);
  assert.equal(
    report.byChannel.web_chat.cases,
    4,
    'the out-of-scope web chat row is not counted',
  );
});

test('a submitted refund pending settlement is not counted as resolved', () => {
  const submitted = record({
    caseId: 'case_submitted_refund',
    workflow: 'refund',
    originChannel: 'voice',
    channelsTouched: ['voice'],
    outcome: 'submitted_pending',
    verifiedAt: null,
    operation: { status: 'pending', externalRef: 'rf_9' },
  });
  const report = measureLedger([submitted]);

  assert.equal(report.totals.verifiedResolutionRate.numerator, 0);
  assert.equal(report.totals.submittedPending, 1);
  assert.equal(report.totals.outcomes.submitted_pending, 1);
  assert.equal(isVerifiedResolution(submitted), false);
});

test('duplicate case records are rejected instead of double counted', () => {
  const first = record({ caseId: 'case_twice' });
  const second = record({ caseId: 'case_twice', originChannel: 'sms', channelsTouched: ['sms'] });

  assert.throws(
    () => measureLedger([first, second]),
    (/** @type {unknown} */ error) => {
      assert.ok(error instanceof LedgerError);
      assert.equal(error.code, 'duplicate_case_id');
      assert.equal(error.details.caseId, 'case_twice');
      return true;
    },
  );
});

test('records with unknown channel or workflow are rejected', () => {
  const badChannel = validateRecord(
    record({ caseId: 'case_bad_channel', originChannel: 'carrier_pigeon', channelsTouched: ['carrier_pigeon'] }),
    0,
  );
  assert.ok(badChannel.some((problem) => problem.includes('originChannel')));

  const badWorkflow = validateRecord(record({ caseId: 'case_bad_workflow', workflow: 'cancel_account' }), 0);
  assert.ok(badWorkflow.some((problem) => problem.includes('workflow')));

  assert.throws(
    () => measureLedger([record({ caseId: 'case_bad', workflow: 'cancel_account' })]),
    (/** @type {unknown} */ error) => {
      assert.ok(error instanceof LedgerError);
      assert.equal(error.code, 'invalid_record');
      return true;
    },
  );
});

test('an empty ledger reports a null rate rather than NaN', () => {
  const report = measureLedger([]);
  assert.equal(report.totals.verifiedResolutionRate.denominator, 0);
  assert.equal(report.totals.verifiedResolutionRate.rate, null);
  assert.equal(report.timeToResolution.meanSeconds, null);
  assert.equal(report.handoffs.rate, null);
});

test('a confirmation timestamped before first contact is not resolved', () => {
  const backwards = record({
    caseId: 'case_backwards',
    firstContactAt: '2026-02-02T09:00:00.000Z',
    verifiedAt: '2026-02-02T08:00:00.000Z',
  });

  assert.equal(isVerifiedResolution(backwards), false);

  const report = measureLedger([backwards]);
  assert.equal(report.totals.verifiedResolutionRate.numerator, 0);
  assert.equal(report.totals.verifiedResolutionRate.denominator, 1);
  assert.deepEqual(report.dataQuality.inconsistentEvidence, ['case_backwards']);
  assert.deepEqual(report.dataQuality.backwardsTimestamps, ['case_backwards']);
  assert.equal(report.timeToResolution.sampleSize, 0);
});

test('the median averages the middle values and p90 stays nearest-rank', () => {
  const offsets = [100, 200];
  const even = measureLedger(
    offsets.map((seconds, index) =>
      record({
        caseId: `case_even_${index}`,
        verifiedAt: new Date(Date.parse('2026-02-02T09:00:00.000Z') + seconds * 1000).toISOString(),
      }),
    ),
  );
  assert.equal(even.timeToResolution.sampleSize, 2);
  assert.equal(even.timeToResolution.medianSeconds, 150);
  assert.equal(even.timeToResolution.meanSeconds, 150);

  const four = measureLedger(
    [10, 20, 30, 1000].map((seconds, index) =>
      record({
        caseId: `case_four_${index}`,
        verifiedAt: new Date(Date.parse('2026-02-02T09:00:00.000Z') + seconds * 1000).toISOString(),
      }),
    ),
  );
  assert.equal(four.timeToResolution.medianSeconds, 25);
  assert.equal(four.timeToResolution.p90Seconds, 1000);
});

test('a handoff followed by a confirmed outcome still counts as resolved', () => {
  const handedOffThenFixed = record({
    caseId: 'case_handoff_then_resolved',
    handoffReason: 'unable_to_complete',
  });
  const report = measureLedger([handedOffThenFixed]);

  assert.equal(report.totals.verifiedResolutionRate.numerator, 1);
  assert.equal(report.handoffs.cases, 1, 'the handoff is still reported as a handoff');
  assert.equal(report.handoffs.byReason.unable_to_complete, 1);
});

test('a ledger mixing companies is rejected', () => {
  const otherCompany = record({ caseId: 'case_other_company', companyId: 'company_other' });

  assert.throws(
    () => measureLedger([record({ caseId: 'case_acme' }), otherCompany]),
    (/** @type {unknown} */ error) => {
      assert.ok(error instanceof LedgerError);
      assert.equal(error.code, 'mixed_company');
      return true;
    },
  );
});

test('repeated channels and multi-channel cases are handled explicitly', () => {
  const repeated = validateRecord(
    record({
      caseId: 'case_repeated_channel',
      channelsTouched: ['web_chat', 'web_chat'],
    }),
    0,
  );
  assert.ok(repeated.some((problem) => problem.includes('must not repeat a channel')));

  const report = measureLedger(records);
  assert.equal(
    report.totals.multiChannelCases,
    3,
    'three fixture requests touch a second channel and are still counted once each',
  );
});

test('the rendered report states the same denominators', () => {
  const markdown = renderReportMarkdown(measureLedger(records));
  assert.match(markdown, /^\| booking_update \| 4 \| 5 \| 80\.0% \|$/m);
  assert.match(markdown, /^\| voice \| 1 \| 2 \| 50\.0% \|$/m);
  assert.match(markdown, /^\| whatsapp \| 0 \| 1 \| 0\.0% \|$/m);
  assert.match(markdown, /Overall: 5\/12 \(41\.7%\)/);
  assert.match(markdown, /duplicate writes 1/);
});
