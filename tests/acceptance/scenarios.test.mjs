import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  CHANNELS,
  EVIDENCE_SOURCES,
  GATES,
  MEASUREMENT_SCENARIOS,
  SCENARIOS,
  SCENARIOS_BY_GATE,
  WORKFLOWS,
} from './lib/scenarios.mjs';
import { renderResultsMarkdown, rollupGates } from './lib/report.mjs';

const KINDS = ['measurement', 'integration', 'sandbox', 'provider'];
const ALLOWED_KEYS = new Set([
  'id',
  'gate',
  'title',
  'kind',
  'channels',
  'workflows',
  'preconditions',
  'steps',
  'expectedEvidence',
  'blockers',
  'automated',
  'harness',
  'testName',
]);

/** The outbound evidence each channel can actually produce. */
const OUTBOUND_EVIDENCE = {
  web_chat: ['customer_transcript', 'execution_trace'],
  email: ['customer_transcript', 'provider_log'],
  voice: ['customer_transcript', 'provider_log'],
  sms: ['customer_transcript', 'provider_log'],
  whatsapp: ['customer_transcript', 'provider_log'],
};

const measurementTestSource = readFileSync(
  new URL('./measurement.test.mjs', import.meta.url),
  'utf8',
);
const declaredTests = new Set(
  [...measurementTestSource.matchAll(/^test\('([^']+)'/gm)].map((match) => match[1]),
);

const ids = SCENARIOS.map((scenario) => scenario.id);

test('all six launch gates are present and have scenarios', () => {
  assert.deepEqual(
    GATES.map((gate) => gate.id),
    ['LG1', 'LG2', 'LG3', 'LG4', 'LG5', 'LG6'],
  );
  for (const gate of GATES) {
    assert.ok(gate.criterion.length > 40, `${gate.id} quotes the acceptance criterion`);
    assert.ok(gate.owners.length > 0, `${gate.id} names the owning agents`);
    assert.ok(SCENARIOS_BY_GATE[gate.id].length > 0, `${gate.id} has at least one scenario`);
  }
  assert.equal(
    GATES.reduce((sum, gate) => sum + SCENARIOS_BY_GATE[gate.id].length, 0),
    SCENARIOS.length,
  );
});

test('scenario identifiers and fields are well formed', () => {
  assert.equal(new Set(ids).size, ids.length, 'scenario ids are unique');
  for (const scenario of SCENARIOS) {
    for (const key of Object.keys(scenario)) {
      assert.ok(ALLOWED_KEYS.has(key), `${scenario.id} has no unexpected field "${key}"`);
    }
    assert.ok(KINDS.includes(scenario.kind), `${scenario.id} has a known kind`);
    assert.ok(scenario.title.length > 10, `${scenario.id} has a title`);
    assert.ok(scenario.steps.length >= 1, `${scenario.id} has reproduction steps`);
    assert.ok(scenario.preconditions.length >= 1, `${scenario.id} states preconditions`);
    assert.ok(scenario.expectedEvidence.length >= 1, `${scenario.id} states expected evidence`);
    for (const channel of scenario.channels) {
      assert.ok(CHANNELS[channel], `${scenario.id} uses a known channel (${channel})`);
    }
    for (const workflow of scenario.workflows) {
      assert.ok(WORKFLOWS[workflow], `${scenario.id} uses a known workflow (${workflow})`);
    }
    for (const item of scenario.expectedEvidence) {
      assert.ok(
        EVIDENCE_SOURCES.includes(item.source),
        `${scenario.id} evidence source "${item.source}" is inspectable`,
      );
      assert.ok(item.detail.length > 15, `${scenario.id} evidence detail is concrete`);
    }
  }
});

test('only measurement scenarios are automated, and their tests exist', () => {
  for (const scenario of SCENARIOS) {
    assert.equal(
      scenario.automated,
      scenario.kind === 'measurement',
      `${scenario.id} is automated only when it can run without services`,
    );
    if (scenario.automated) {
      assert.equal(scenario.harness, 'measurement.test.mjs', `${scenario.id} names its harness`);
      assert.ok(
        declaredTests.has(String(scenario.testName)),
        `${scenario.id} points at a test that exists: ${scenario.testName}`,
      );
      assert.deepEqual(scenario.blockers, [], `${scenario.id} runs today`);
      for (const item of scenario.expectedEvidence) {
        assert.equal(
          item.source,
          'measurement_report',
          `${scenario.id} may only claim measurement evidence`,
        );
      }
    } else {
      assert.ok(
        scenario.blockers.length > 0,
        `${scenario.id} must name what blocks it instead of claiming a result`,
      );
      assert.equal(scenario.testName, undefined);
    }
  }
});

test('every channel has an inbound request and an outbound reply scenario', () => {
  for (const channel of Object.keys(CHANNELS)) {
    const covering = SCENARIOS.filter(
      (scenario) =>
        scenario.kind !== 'measurement' &&
        scenario.channels.includes(channel) &&
        OUTBOUND_EVIDENCE[channel].every((source) =>
          scenario.expectedEvidence.some((item) => item.source === source),
        ),
    );
    assert.ok(
      covering.length > 0,
      `${CHANNELS[channel]} has a scenario proving both the inbound request and the outbound reply`,
    );
  }
});

test('the voice gate requires a provisioned Australian local number', () => {
  const voice = SCENARIOS.filter(
    (scenario) => scenario.kind === 'provider' && scenario.channels.includes('voice'),
  );
  assert.ok(voice.length > 0, 'voice has a provider-backed scenario');
  for (const scenario of voice) {
    assert.ok(
      scenario.blockers.some((blocker) => /Australian local number/i.test(blocker)),
      `${scenario.id} names the Australian number dependency`,
    );
    assert.ok(
      scenario.preconditions.some((step) => /Australian local number/i.test(step)),
      `${scenario.id} requires the number before the call`,
    );
    assert.ok(
      scenario.expectedEvidence.some((item) => /call detail record/i.test(item.detail)),
      `${scenario.id} requires telephony evidence, not a local simulation`,
    );
  }
});

test('verification, authority, and shared-contact denial are covered', () => {
  const titles = SCENARIOS.map((scenario) => `${scenario.id} ${scenario.title}`.toLowerCase());
  const require = (/** @type {RegExp} */ pattern, /** @type {string} */ what) => {
    assert.ok(titles.some((title) => pattern.test(title)), `catalogue covers ${what}`);
  };

  require(/shared phone/, 'a shared phone denial');
  require(/shared inbox/, 'a shared inbox denial');
  require(/caller id alone/, 'a voice caller-ID denial');
  require(/authority/, 'authority over the specific booking');
  require(/verification succeeds/, 'a successful verification flow');
  require(/expiry or attempt limits/, 'a blocked verification flow');
  require(/company boundary/, 'company-scoped reads');

  const identityBlocked = SCENARIOS.find((scenario) => scenario.id === 'LG3-IDENTITY-02');
  assert.ok(identityBlocked);
  assert.ok(
    identityBlocked.expectedEvidence.some((item) => /blocked attempts and expiry/i.test(item.detail)),
    'the blocked verification flow records attempt limits and expiry',
  );

  const identitySuccess = SCENARIOS.find((scenario) => scenario.id === 'LG3-IDENTITY-01');
  assert.ok(identitySuccess);
  assert.ok(
    identitySuccess.expectedEvidence.some((item) => /appears nowhere in evidence/i.test(item.detail)),
    'verification secrets stay out of transcripts and traces',
  );
});

test('duplicate write recovery and ownership interlocks are covered', () => {
  const lg5 = SCENARIOS_BY_GATE.LG5;
  assert.ok(
    lg5.some((scenario) => /duplicate inbound/i.test(scenario.title)),
    'duplicate message delivery is covered',
  );
  assert.ok(
    lg5.some((scenario) => /concurrent confirmations/i.test(scenario.title)),
    'concurrent confirmations on two channels are covered',
  );
  assert.ok(
    lg5.some((scenario) => /timeout after a successful write/i.test(scenario.title)),
    'a timeout after a successful write is covered',
  );
  assert.ok(
    lg5.some((scenario) => /undeterminable/i.test(scenario.title)),
    'an unknown write outcome is distinguished from a rejection',
  );
  const inflight = lg5.find((scenario) => scenario.id === 'LG5-HANDOFF-INFLIGHT-01');
  assert.ok(inflight);
  assert.ok(
    inflight.expectedEvidence.some((item) => /no new automated dispatch/i.test(item.detail)),
    'handoff stops automated dispatch',
  );

  const handoff = SCENARIOS_BY_GATE.LG6;
  assert.ok(handoff.some((scenario) => /uncertain transaction/i.test(scenario.title)));
  assert.ok(handoff.some((scenario) => /without an attempted write/i.test(scenario.title)));
  assert.ok(
    handoff[0].expectedEvidence.some((item) => /automated writes paused while owned/i.test(item.detail)),
    'ownership pauses automated writes',
  );
});

test('approval gating and threshold boundaries are covered', () => {
  const lg4 = SCENARIOS_BY_GATE.LG4;
  const above = lg4.find((scenario) => scenario.id === 'LG4-APPROVAL-01');
  assert.ok(above);
  assert.ok(
    above.expectedEvidence.some((item) => /zero payment instructions before approval/i.test(item.detail)),
    'no payment instruction before approval',
  );
  assert.ok(lg4.some((scenario) => /unauthorized operator approval/i.test(scenario.title)));
  assert.ok(lg4.some((scenario) => /invalidates prior approval/i.test(scenario.title)));
  assert.ok(lg4.some((scenario) => /below-threshold/i.test(scenario.title)));
  assert.ok(lg4.some((scenario) => /conflicting policy/i.test(scenario.title)));
});

test('every initial workflow has a sandbox success and a blocked scenario', () => {
  for (const workflow of Object.keys(WORKFLOWS)) {
    const sandbox = SCENARIOS_BY_GATE.LG3.filter(
      (scenario) => scenario.kind === 'sandbox' && scenario.workflows.includes(workflow),
    );
    assert.ok(
      sandbox.some((scenario) => /succeeds/i.test(scenario.title)),
      `${WORKFLOWS[workflow]} has a sandbox success scenario`,
    );
    assert.ok(
      sandbox.some((scenario) => /blocked|fails|rejected/i.test(scenario.title)),
      `${WORKFLOWS[workflow]} has a sandbox blocked or failed scenario`,
    );
  }
});

test('measurement scenarios cover the required reporting rules', () => {
  assert.equal(MEASUREMENT_SCENARIOS.length, 12);

  /** @type {Record<string, string>} */
  const expected = {
    'M-01': 'denominator includes failed, handed off, and pending requests',
    'M-02': 'a pending operation is excluded from resolved counts',
    'M-03': 'a resumed multi-channel case is counted once and attributed to its origin channel',
    'M-04': 'verified resolution rate is broken down by workflow and channel',
    'M-05': 'time to resolution is computed only from resolved cases',
    'M-06': 'repeat contact for the same issue is counted per case',
    'M-07': 'handoff reasons are counted without removing the case from the denominator',
    'M-08': 'duplicate writes and unauthorized actions are counted per case',
    'M-09': 'out-of-scope requests are excluded from the denominator',
    'M-10': 'a submitted refund pending settlement is not counted as resolved',
    'M-11': 'duplicate case records are rejected instead of double counted',
    'M-12': 'records with unknown channel or workflow are rejected',
  };

  for (const [id, testName] of Object.entries(expected)) {
    const scenario = MEASUREMENT_SCENARIOS.find((candidate) => candidate.id === id);
    assert.ok(scenario, `${id} exists`);
    assert.equal(scenario.testName, testName, `${id} points at its rule test`);
    assert.ok(declaredTests.has(testName), `${testName} is implemented`);
  }
});

test('the report is fail-closed and never marks a gate verified without evidence', () => {
  const rollup = rollupGates();
  assert.equal(GATES.length, 6);
  for (const gate of rollup) {
    assert.equal(gate.status, 'pending', `${gate.id} is pending without evidence`);
    assert.ok(gate.pendingCount > 0);
    assert.equal(gate.pendingByKind.measurement, 0, 'measurement tests never hold a gate open');
    assert.equal(gate.automatedCount, gate.scenarioCount - gate.behaviouralCount);
  }

  const markdown = renderResultsMarkdown({
    suite: { passed: 28, failed: 0, commands: ['node --test tests/acceptance'], exitCode: 0 },
    environment: { node: 'v00.0.0', branch: 'test', generatedAt: '2026-01-01T00:00:00.000Z' },
  });
  assert.match(markdown, /\*\*0 of 6 launch gates verified\.\*\*/);
  assert.match(markdown, /No gate can be verified from local specification tests/);
  assert.match(markdown, /No provider transport was exercised/);
  assert.match(markdown, /fixtures\/ledger-synthetic\.json` is synthetic/);
});

test('a gate with no behavioural scenarios is never verified', () => {
  const empty = rollupGates({ scenarios: [] });
  for (const gate of empty) {
    assert.equal(gate.status, 'pending', `${gate.id} cannot be verified with no scenarios`);
    assert.equal(gate.scenarioCount, 0);
  }

  const markdown = renderResultsMarkdown({
    scenarios: [],
    environment: { node: 'v00.0.0', branch: 'test', generatedAt: '2026-01-01T00:00:00.000Z' },
  });
  assert.match(markdown, /\*\*0 of 6 launch gates verified\.\*\*/);
});

test('a gate flips to verified only when every behavioural scenario is evidenced', () => {
  /** Evidence objects invented inside this test to exercise the rollup. */
  const unitTestEvidence = SCENARIOS_BY_GATE.LG4.map((scenario) => ({
    scenarioId: scenario.id,
    recordedBy: 'unit-test-rollup',
    recordedAt: '2026-01-01T00:00:00.000Z',
    providerBacked: true,
    reference: `unit-test-only ${scenario.id}`,
  }));

  const rollup = rollupGates({ evidence: unitTestEvidence });
  assert.equal(rollup.find((gate) => gate.id === 'LG4').status, 'verified');
  assert.equal(
    rollup.find((gate) => gate.id === 'LG1').status,
    'pending',
    'evidencing one gate does not verify another',
  );

  const partial = rollupGates({ evidence: unitTestEvidence.slice(0, 1) });
  assert.equal(
    partial.find((gate) => gate.id === 'LG4').status,
    'pending',
    'one evidenced scenario does not verify a gate',
  );
});

test('stub evidence with missing fields cannot flip a gate', () => {
  const stubs = [
    { scenarioId: 'LG1-CHAT-01', recordedBy: '', recordedAt: '', providerBacked: true, reference: '' },
    {
      scenarioId: 'LG3-BOOKING-01',
      recordedBy: 'tester',
      recordedAt: '2026-01-01T00:00:00.000Z',
      providerBacked: false,
      reference: 'local fake',
    },
    {
      scenarioId: 'not-a-scenario',
      recordedBy: 'tester',
      recordedAt: '2026-01-01T00:00:00.000Z',
      providerBacked: true,
      reference: 'nowhere',
    },
  ];

  const rollup = rollupGates({ evidence: stubs });
  for (const gate of rollup) {
    assert.equal(gate.status, 'pending');
    assert.equal(gate.pendingCount, gate.behaviouralCount - gate.pendingByKind.measurement);
  }
  assert.equal(rollup.find((gate) => gate.id === 'LG5').pendingByKind.integration, 5);
});
