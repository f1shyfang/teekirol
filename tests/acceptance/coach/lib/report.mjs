/**
 * Pass/fail/pending accounting and the report files.
 *
 * `PASS`, `FAIL` and `PENDING` are the only outcomes. A pending check is a requirement this
 * run could not observe; it keeps the run non-zero, so an unimplemented entry point can never
 * read as a passing assertion. The report is written as compact JSON and as Markdown, outside
 * the repository, and both carry the same checks, metrics and evidence.
 */

export function check(id, expected, observed, detail = '', evidence = []) {
  const status = JSON.stringify(expected) === JSON.stringify(observed) ? 'pass' : 'fail';
  return { id, status, expected, observed, detail, evidence };
}

export function pending(id, detail, expected = null, evidence = []) {
  return { id, status: 'pending', expected, observed: null, detail, evidence };
}

export function section(id, title, checks, metrics) {
  return { id, title, checks, ...(metrics === undefined ? {} : { metrics }) };
}

export function flatten(sections) {
  return sections.flatMap((entry) => entry.checks.map((row) => ({ section: entry.id, ...row })));
}

export function totals(sections) {
  const rows = flatten(sections);
  return {
    checks: rows.length,
    pass: rows.filter((row) => row.status === 'pass').length,
    fail: rows.filter((row) => row.status === 'fail').length,
    pending: rows.filter((row) => row.status === 'pending').length,
  };
}

/** The exit code: only a run with no failure and no pending requirement may succeed. */
export function exitCode(sections) {
  const counts = totals(sections);
  return counts.fail === 0 && counts.pending === 0 ? 0 : 1;
}

function truncate(value, limit = 400) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text === undefined) return '';
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

export function markdown(report) {
  const lines = [];
  lines.push('# Coach rehearsal and calibration report');
  lines.push('');
  lines.push(`- generated: ${report.generatedAt}`);
  lines.push(`- node: ${report.environment.node}`);
  lines.push(`- repository: ${report.environment.repository}`);
  lines.push(`- calibration corpus: ${report.environment.calibrationDir ?? 'not configured'}`);
  lines.push(`- database: ${report.environment.database ?? 'not configured'}`);
  lines.push(`- checks: ${report.totals.checks} (pass ${report.totals.pass}, fail ${report.totals.fail}, pending ${report.totals.pending})`);
  lines.push('');

  for (const entry of report.sections) {
    const counts = {
      pass: entry.checks.filter((row) => row.status === 'pass').length,
      fail: entry.checks.filter((row) => row.status === 'fail').length,
      pending: entry.checks.filter((row) => row.status === 'pending').length,
    };
    lines.push(`## ${entry.title} (${entry.id})`);
    lines.push('');
    lines.push(`${counts.pass} pass, ${counts.fail} fail, ${counts.pending} pending`);
    lines.push('');
    lines.push('| Check | Status | Expected | Observed |');
    lines.push('| --- | --- | --- | --- |');
    for (const row of entry.checks) {
      lines.push(
        `| \`${row.id}\` | ${row.status} | ${truncate(row.expected, 220).replace(/\|/g, '\\|')} | ${truncate(row.observed, 220).replace(/\|/g, '\\|')} |`,
      );
    }
    lines.push('');
    for (const row of entry.checks) {
      if (row.detail === '') continue;
      lines.push(`- \`${row.id}\`: ${row.detail}`);
    }
    if (entry.metrics !== undefined) {
      lines.push('');
      lines.push('<details><summary>metrics</summary>');
      lines.push('');
      lines.push('```json');
      lines.push(JSON.stringify(entry.metrics, null, 1));
      lines.push('```');
      lines.push('</details>');
    }
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

export function printSummary(sections, reportPath) {
  const counts = totals(sections);
  for (const entry of sections) {
    const fail = entry.checks.filter((row) => row.status === 'fail').length;
    const pend = entry.checks.filter((row) => row.status === 'pending').length;
    const pass = entry.checks.filter((row) => row.status === 'pass').length;
    console.log(`${entry.id}: ${pass} pass, ${fail} fail, ${pend} pending`);
    for (const row of entry.checks) {
      if (row.status === 'pass') continue;
      console.log(`  ${row.status.toUpperCase()} ${row.id}: ${row.detail === '' ? '' : row.detail}`);
    }
  }
  console.log('');
  console.log(`${counts.pass} of ${counts.checks} checks passed; ${counts.fail} failed; ${counts.pending} pending.`);
  console.log(`report: ${reportPath}`);
}
