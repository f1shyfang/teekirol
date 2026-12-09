/**
 * Results report for the acceptance catalogue.
 *
 * The report is fail-closed: a launch gate is only marked verified when it has
 * behavioural scenarios and every one of them has recorded evidence. A scenario
 * that expects `provider_log` or `backend_sandbox` evidence additionally
 * requires `providerBacked: true`, so a fixture run cannot stand in for a real
 * provider or sandbox observation. With no evidence recorded — the current
 * state — every gate reports pending and the report says so in the headline.
 */

import { GATES, SCENARIOS, ISSUE_URL, CHANNELS, WORKFLOWS } from './scenarios.mjs';

/**
 * @typedef {{
 *   scenarioId: string,
 *   recordedBy: string,
 *   recordedAt: string,
 *   providerBacked: boolean,
 *   reference: string,
 * }} EvidenceRecord
 */

/** Scenario sources that only a real provider or sandbox can produce. */
const PROVIDER_SOURCE_KINDS = new Set(['provider_log', 'backend_sandbox']);

/**
 * A recorded evidence entry is only usable when it names a known scenario, an
 * actor, a timestamp, and a reference, and when it is provider backed if the
 * scenario expects provider or sandbox evidence. Anything else is ignored, so an
 * empty or fabricated stub cannot flip a gate.
 * @param {EvidenceRecord} item
 * @param {typeof SCENARIOS} scenarios
 */
export function isAcceptableEvidence(item, scenarios = SCENARIOS) {
  if (typeof item !== 'object' || item === null) return false;
  const scenario = scenarios.find((candidate) => candidate.id === item.scenarioId);
  if (!scenario) return false;
  if (typeof item.recordedBy !== 'string' || item.recordedBy.trim() === '') return false;
  if (typeof item.recordedAt !== 'string' || item.recordedAt.trim() === '') return false;
  if (typeof item.reference !== 'string' || item.reference.trim() === '') return false;

  const needsProvider = scenario.expectedEvidence.some((entry) => PROVIDER_SOURCE_KINDS.has(entry.source));
  if (needsProvider && item.providerBacked !== true) return false;
  return true;
}

/**
 * @param {{
 *   gates?: typeof GATES,
 *   scenarios?: typeof SCENARIOS,
 *   evidence?: EvidenceRecord[],
 * }} [input]
 */
export function rollupGates({ gates = GATES, scenarios = SCENARIOS, evidence = [] } = {}) {
  const recorded = new Set(
    evidence
      .filter((item) => isAcceptableEvidence(item, scenarios))
      .map((item) => item.scenarioId),
  );

  return gates.map((gate) => {
    const gateScenarios = scenarios.filter((scenario) => scenario.gate === gate.id);
    // Measurement scenarios are specification tests: they run locally and can
    // never carry provider or customer evidence, so they do not hold a gate
    // open and cannot satisfy one either.
    const behavioural = gateScenarios.filter((scenario) => scenario.kind !== 'measurement');
    const pending = behavioural.filter((scenario) => !recorded.has(scenario.id));
    const countByKind = (/** @type {string} */ kind) =>
      pending.filter((scenario) => scenario.kind === kind).length;

    return {
      ...gate,
      scenarios: gateScenarios,
      scenarioCount: gateScenarios.length,
      automatedCount: gateScenarios.filter((scenario) => scenario.automated).length,
      behaviouralCount: behavioural.length,
      pendingCount: pending.length,
      pendingByKind: {
        integration: countByKind('integration'),
        sandbox: countByKind('sandbox'),
        provider: countByKind('provider'),
        measurement: 0,
      },
      status: behavioural.length > 0 && pending.length === 0 ? 'verified' : 'pending',
    };
  });
}

/** @param {string} value */
function escapePipes(value) {
  return value.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

/**
 * @param {{
 *   suite?: { passed: number, failed: number, total: number, commands: string[], exitCode: number },
 *   evidence?: EvidenceRecord[],
 *   environment?: { node: string, branch: string, generatedAt: string },
 *   scenarios?: typeof SCENARIOS,
 *   gates?: typeof GATES,
 * }} [input]
 */
export function renderResultsMarkdown({
  suite = { passed: 0, failed: 0, total: 0, commands: [], exitCode: 0 },
  evidence = [],
  environment = { node: process.version, branch: 'unknown', generatedAt: new Date().toISOString() },
  scenarios = SCENARIOS,
  gates = GATES,
} = {}) {
  const rollup = rollupGates({ gates, scenarios, evidence });
  const verifiedGates = rollup.filter((gate) => gate.status === 'verified').length;
  const allScenarios = rollup.flatMap((gate) => gate.scenarios);
  const measurement = allScenarios
    .filter((scenario) => scenario.kind === 'measurement')
    .sort((a, b) => (a.id < b.id ? -1 : 1));

  /** @type {string[]} */
  const lines = [];

  lines.push('# Acceptance results');
  lines.push('');
  lines.push(`Source: ${ISSUE_URL} (initial assignment Q).`);
  lines.push('');
  lines.push(
    `**${verifiedGates} of ${rollup.length} launch gates verified.** ` +
      'No gate can be verified from local specification tests: each one needs provider, sandbox, or end-to-end evidence from the owning agents.',
  );
  lines.push('');
  lines.push(
    `Generated ${environment.generatedAt} on Node \`${environment.node}\` from branch \`${environment.branch}\`. Regenerate with the command below after any catalogue change.`,
  );
  lines.push('');
  lines.push(
    `Local specification suite: ${suite.passed} passing, ${suite.failed} failing, ${suite.total} discovered, exit ${suite.exitCode}. ` +
      'That suite exercises measurement and counting semantics on synthetic data only.',
  );
  lines.push('');

  lines.push('## Gate status');
  lines.push('');
  lines.push('| Gate | Criterion | Scenarios | Automated locally | Pending evidence | Status |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const gate of rollup) {
    const pendingParts = Object.entries(gate.pendingByKind)
      .filter(([, count]) => count > 0)
      .map(([kind, count]) => `${count} ${kind}`);
    lines.push(
      `| ${gate.id} ${gate.title} | ${escapePipes(gate.criterion)} | ${gate.scenarioCount} | ${gate.automatedCount} | ${pendingParts.length > 0 ? pendingParts.join(', ') : 'none'} | ${gate.status} |`,
    );
  }
  lines.push('');

  lines.push('## Scenarios by gate');
  lines.push('');
  for (const gate of rollup) {
    lines.push(`### ${gate.id} · ${gate.title} — ${gate.status}`);
    lines.push('');
    lines.push(`Criterion: ${gate.criterion}`);
    lines.push('');
    lines.push(`Owners: ${gate.owners.join(', ')}. Blocker: ${gate.blocker}`);
    lines.push('');
    lines.push('| Scenario | Kind | Runs here | Blocked on | Evidence to inspect |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const scenario of gate.scenarios) {
      const evidenceText = scenario.expectedEvidence
        .map((item) => `${item.source}: ${item.detail}`)
        .join('; ');
      const runs = scenario.automated ? `yes — ${scenario.testName}` : 'no';
      const blocked = scenario.blockers.length > 0 ? scenario.blockers.join('; ') : 'none';
      lines.push(
        `| ${scenario.id} ${escapePipes(scenario.title)} | ${scenario.kind} | ${escapePipes(runs)} | ${escapePipes(blocked)} | ${escapePipes(evidenceText)} |`,
      );
    }
    lines.push('');
  }

  lines.push('## Measurement semantics');
  lines.push('');
  lines.push(
    'These run locally with no dependencies and no services. They define the counting rules the eventual PostgreSQL query must satisfy.',
  );
  lines.push('');
  lines.push('| Scenario | Rule under test | Test | Gate |');
  lines.push('| --- | --- | --- | --- |');
  for (const scenario of measurement) {
    lines.push(
      `| ${scenario.id} | ${escapePipes(scenario.title)} | \`${scenario.testName}\` | ${scenario.gate} |`,
    );
  }
  lines.push('');

  lines.push('## Reproducing locally');
  lines.push('');
  for (const command of suite.commands) {
    lines.push(`- \`${command}\``);
  }
  lines.push('');
  lines.push(
    'Requirements: Node 22 or newer and a checkout of this branch. No install step, no database, no credentials, no network.',
  );
  lines.push('');

  lines.push('## What this report does not show');
  lines.push('');
  lines.push('- No provider transport was exercised: no call to an Australian local number, no SMS, WhatsApp, or email delivery.');
  lines.push('- No backend sandbox was called: no booking, refund, or card issuer evidence exists.');
  lines.push('- No end-to-end request ran through the API, AI service, case store, policy engine, or operator queue.');
  lines.push('- `fixtures/ledger-synthetic.json` is synthetic. It proves counting rules, not customer outcomes.');
  lines.push('');
  lines.push(
    `Channels in scope: ${Object.values(CHANNELS).join(', ')}. Workflows in scope: ${Object.values(WORKFLOWS).join(', ')}.`,
  );
  lines.push('');

  return `${lines.join('\n')}`;
}
