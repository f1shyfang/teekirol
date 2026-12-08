/**
 * Verified resolution measurement.
 *
 * This is the executable definition of the reporting rules in issue #1:
 * "Measure verified resolution rate as requests with a confirmed outcome
 * divided by all in-scope requests, including failures and handoffs in the
 * denominator. Break it down by workflow and channel, and track time to
 * resolution, repeat contact for the same issue, handoff reasons, duplicate
 * writes, and unauthorized actions."
 *
 * The module is dependency-free on purpose: it runs on plain Node with no
 * install, and it consumes a case ledger rather than a database. The ledger
 * contract below is what the case and operation stores (B/E) have to expose for
 * the same numbers to be reported from PostgreSQL. When that query lands, its
 * output must satisfy the same tests in measurement.test.mjs.
 */

export const CHANNELS = Object.freeze(['web_chat', 'email', 'voice', 'sms', 'whatsapp']);
export const WORKFLOWS = Object.freeze([
  'booking_update',
  'refund',
  'card_replacement',
  'identity_verification',
]);
export const OUTCOMES = Object.freeze([
  'confirmed',
  'submitted_pending',
  'failed',
  'pending_review',
  'open',
]);
export const OPERATION_STATUSES = Object.freeze(['confirmed', 'pending', 'failed', 'unknown', 'none']);

/** Seed set of handoff reasons from the product brief. The set is open. */
export const KNOWN_HANDOFF_REASONS = Object.freeze([
  'customer_requested',
  'required_approval',
  'unresolved_identity',
  'unable_to_complete',
  'uncertain_transaction',
  'backend_failure',
]);

export class LedgerError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
    this.details = details;
  }
}

/**
 * @typedef {{
 *   caseId: string,
 *   companyId: string,
 *   workflow: string,
 *   originChannel: string,
 *   channelsTouched: string[],
 *   firstContactAt: string,
 *   inScope: boolean,
 *   outcome: string,
 *   verifiedAt: string | null,
 *   operation: { status: string, externalRef: string | null },
 *   handoffReason: string | null,
 *   repeatContacts: number,
 *   duplicateWrites: number,
 *   unauthorizedAttempts: number,
 * }} CaseRecord
 *
 * @typedef {{
 *   numerator: number,
 *   denominator: number,
 *   rate: number | null,
 * }} Rate
 */

const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** @param {number} value @param {number} digits */
function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** @param {unknown} value */
function isIsoTimestamp(value) {
  return typeof value === 'string' && ISO_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
}

/** @param {unknown} value */
function isCount(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * Validate one ledger record. Returns a list of problems; empty means valid.
 * @param {unknown} record
 * @param {number} index
 * @returns {string[]}
 */
export function validateRecord(record, index) {
  const problems = [];
  const where = `record[${index}]`;
  if (typeof record !== 'object' || record === null) return [`${where} is not an object`];
  const candidate = /** @type {Record<string, unknown>} */ (record);

  for (const field of ['caseId', 'companyId', 'workflow', 'originChannel', 'firstContactAt']) {
    if (typeof candidate[field] !== 'string' || candidate[field] === '') {
      problems.push(`${where}.${field} must be a non-empty string`);
    }
  }
  if (!isIsoTimestamp(candidate.firstContactAt)) {
    problems.push(`${where}.firstContactAt must be an ISO 8601 UTC timestamp`);
  }
  if (!WORKFLOWS.includes(String(candidate.workflow))) {
    problems.push(`${where}.workflow "${String(candidate.workflow)}" is not a known workflow`);
  }
  if (!CHANNELS.includes(String(candidate.originChannel))) {
    problems.push(`${where}.originChannel "${String(candidate.originChannel)}" is not a known channel`);
  }
  if (typeof candidate.inScope !== 'boolean') {
    problems.push(`${where}.inScope must be a boolean`);
  }
  if (!OUTCOMES.includes(String(candidate.outcome))) {
    problems.push(`${where}.outcome "${String(candidate.outcome)}" is not a known outcome`);
  }
  if (candidate.verifiedAt !== null && !isIsoTimestamp(candidate.verifiedAt)) {
    problems.push(`${where}.verifiedAt must be an ISO 8601 UTC timestamp or null`);
  }
  for (const field of ['repeatContacts', 'duplicateWrites', 'unauthorizedAttempts']) {
    if (!isCount(candidate[field])) {
      problems.push(`${where}.${field} must be a non-negative integer`);
    }
  }
  if (candidate.handoffReason !== null && typeof candidate.handoffReason !== 'string') {
    problems.push(`${where}.handoffReason must be a string or null`);
  }

  const channelsTouched = candidate.channelsTouched;
  if (!Array.isArray(channelsTouched) || channelsTouched.length === 0) {
    problems.push(`${where}.channelsTouched must be a non-empty array`);
  } else {
    for (const channel of channelsTouched) {
      if (!CHANNELS.includes(String(channel))) {
        problems.push(`${where}.channelsTouched contains unknown channel "${String(channel)}"`);
      }
    }
    if (!channelsTouched.includes(String(candidate.originChannel))) {
      problems.push(`${where}.originChannel must appear in channelsTouched`);
    }
    if (new Set(channelsTouched).size !== channelsTouched.length) {
      problems.push(`${where}.channelsTouched must not repeat a channel`);
    }
  }

  const operation = candidate.operation;
  if (typeof operation !== 'object' || operation === null) {
    problems.push(`${where}.operation must be an object`);
  } else {
    const op = /** @type {Record<string, unknown>} */ (operation);
    if (!OPERATION_STATUSES.includes(String(op.status))) {
      problems.push(`${where}.operation.status "${String(op.status)}" is not a known status`);
    }
    if (op.externalRef !== null && typeof op.externalRef !== 'string') {
      problems.push(`${where}.operation.externalRef must be a string or null`);
    }
  }

  return problems;
}

/**
 * A request counts as resolved only when all four hold: the case outcome is
 * confirmed, the backend operation is confirmed, the confirmation carries a
 * verified timestamp, and that timestamp is not earlier than first contact. A
 * submitted refund, an attempted action, a handoff on its own, or a help
 * article does not qualify. Pending or unknown operations never qualify.
 *
 * A handoff followed by a confirmed outcome does count: the transfer is not the
 * resolution, the verified result is.
 * @param {CaseRecord} record
 */
export function isVerifiedResolution(record) {
  return (
    record.outcome === 'confirmed' &&
    record.operation.status === 'confirmed' &&
    isIsoTimestamp(record.verifiedAt) &&
    Date.parse(record.verifiedAt) >= Date.parse(record.firstContactAt)
  );
}

/**
 * A record that claims a confirmed outcome without a confirmed operation cannot
 * be trusted as a resolution, and cannot be silently rounded up either.
 * @param {CaseRecord} record
 */
export function isInconsistentEvidence(record) {
  return record.outcome === 'confirmed' && !isVerifiedResolution(record);
}

/** Nearest-rank percentile, used for p90. @param {number[]} values */
function percentile(values, fraction) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(fraction * sorted.length);
  return sorted[Math.min(Math.max(rank, 1), sorted.length) - 1];
}

/** True median, averaging the two middle values for an even sample. @param {number[]} values */
function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : round((sorted[middle - 1] + sorted[middle]) / 2, 1);
}

/**
 * Summarise one group of in-scope cases. The group denominator is the size of
 * the group, so group denominators sum to the overall denominator and failures,
 * handoffs, and pending work stay inside every denominator.
 * @param {CaseRecord[]} records
 * @returns {{
 *   cases: number,
 *   resolved: number,
 *   verifiedResolutionRate: Rate,
 *   outcomes: Record<string, number>,
 *   handoffs: number,
 *   pendingOperations: number,
 * }}
 */
function summarise(records) {
  const resolved = records.filter(isVerifiedResolution).length;
  /** @type {Record<string, number>} */
  const outcomes = {};
  for (const record of records) {
    outcomes[record.outcome] = (outcomes[record.outcome] ?? 0) + 1;
  }
  const handoffs = records.filter((record) => record.handoffReason !== null).length;

  return {
    cases: records.length,
    resolved,
    verifiedResolutionRate: {
      numerator: resolved,
      denominator: records.length,
      rate: records.length === 0 ? null : round(resolved / records.length, 4),
    },
    outcomes,
    handoffs,
    pendingOperations: records.filter(
      (record) => record.operation.status === 'pending' || record.operation.status === 'unknown',
    ).length,
  };
}

/**
 * Measure verified resolution across a company-scoped case ledger.
 *
 * Counting rules, all covered by measurement.test.mjs:
 * - the denominator is every in-scope case, including failures, handoffs,
 *   pending work, and open requests;
 * - out-of-scope records are excluded from the rate and reported separately;
 * - a case is one row, so a resumed multi-channel request counts once and is
 *   attributed to the channel that started it;
 * - pending, unknown, submitted-pending, and failed operations are never
 *   counted as resolved;
 * - duplicate case ids raise instead of inflating the rate;
 * - one report covers one company, so tenant boundaries cannot silently merge.
 *
 * The ledger cannot detect a store that splits one request across two case ids.
 * That is a case-store guarantee, not something a query can repair.
 *
 * @param {unknown[]} records
 * @returns {{
 *   totals: ReturnType<typeof summarise> & {
 *     inScope: number,
 *     outOfScope: number,
 *     records: number,
 *     unresolved: number,
 *     submittedPending: number,
 *     failed: number,
 *     multiChannelCases: number,
 *   },
 *   byWorkflow: Record<string, ReturnType<typeof summarise> & { workflow: string }>,
 *   byChannel: Record<string, ReturnType<typeof summarise> & { channel: string }>,
 *   matrix: Record<string, Record<string, Rate>>,
 *   timeToResolution: {
 *     sampleSize: number,
 *     meanSeconds: number | null,
 *     medianSeconds: number | null,
 *     p90Seconds: number | null,
 *   },
 *   repeatContacts: { totalContacts: number, cases: number, rate: number | null },
 *   handoffs: { cases: number, rate: number | null, byReason: Record<string, number> },
 *   duplicateWrites: { total: number, casesAffected: number },
 *   unauthorizedActions: { total: number, casesAffected: number },
 *   dataQuality: {
 *     inconsistentEvidence: string[],
 *     backwardsTimestamps: string[],
 *     pendingOperations: number,
 *   },
 * }}
 */
export function measureLedger(records) {
  if (!Array.isArray(records)) {
    throw new LedgerError('invalid_ledger', 'ledger must be an array of case records');
  }

  const problems = records.flatMap((record, index) => validateRecord(record, index));
  if (problems.length > 0) {
    throw new LedgerError('invalid_record', `ledger contains invalid records:\n${problems.join('\n')}`, {
      problems,
    });
  }

  const typed = /** @type {CaseRecord[]} */ (records);
  const companies = new Set(typed.map((record) => record.companyId));
  if (companies.size > 1) {
    throw new LedgerError(
      'mixed_company',
      `ledger mixes ${companies.size} companies; report one company at a time`,
      { companies: [...companies] },
    );
  }

  /** @type {Map<string, CaseRecord>} */
  const seen = new Map();
  for (const record of typed) {
    const existing = seen.get(record.caseId);
    if (existing) {
      throw new LedgerError(
        'duplicate_case_id',
        `case ${record.caseId} appears more than once; counting it twice would inflate the rate`,
        { caseId: record.caseId },
      );
    }
    seen.set(record.caseId, record);
  }

  const inScope = typed.filter((record) => record.inScope);
  const outOfScope = typed.filter((record) => !record.inScope);

  const totals = {
    ...summarise(inScope),
    inScope: inScope.length,
    outOfScope: outOfScope.length,
    records: typed.length,
    unresolved: inScope.filter((record) => !isVerifiedResolution(record)).length,
    submittedPending: inScope.filter((record) => record.outcome === 'submitted_pending').length,
    failed: inScope.filter((record) => record.outcome === 'failed').length,
    multiChannelCases: inScope.filter((record) => record.channelsTouched.length > 1).length,
  };

  /** @type {Record<string, ReturnType<typeof summarise> & { workflow: string }>} */
  const byWorkflow = {};
  for (const workflow of WORKFLOWS) {
    byWorkflow[workflow] = {
      workflow,
      ...summarise(inScope.filter((record) => record.workflow === workflow)),
    };
  }

  /** @type {Record<string, ReturnType<typeof summarise> & { channel: string }>} */
  const byChannel = {};
  for (const channel of CHANNELS) {
    byChannel[channel] = {
      channel,
      ...summarise(inScope.filter((record) => record.originChannel === channel)),
    };
  }

  /** @type {Record<string, Record<string, Rate>>} */
  const matrix = {};
  for (const workflow of WORKFLOWS) {
    matrix[workflow] = {};
    for (const channel of CHANNELS) {
      const subset = inScope.filter(
        (record) => record.workflow === workflow && record.originChannel === channel,
      );
      const resolved = subset.filter(isVerifiedResolution).length;
      matrix[workflow][channel] = {
        numerator: resolved,
        denominator: subset.length,
        rate: subset.length === 0 ? null : round(resolved / subset.length, 4),
      };
    }
  }

  const resolvedRecords = inScope.filter(isVerifiedResolution);
  const durations = resolvedRecords.map(
    (record) =>
      (Date.parse(/** @type {string} */ (record.verifiedAt)) - Date.parse(record.firstContactAt)) / 1000,
  );
  const backwardsTimestamps = inScope
    .filter(
      (record) =>
        isIsoTimestamp(record.verifiedAt) &&
        Date.parse(/** @type {string} */ (record.verifiedAt)) < Date.parse(record.firstContactAt),
    )
    .map((record) => record.caseId);

  const timeToResolution = {
    sampleSize: durations.length,
    meanSeconds:
      durations.length === 0
        ? null
        : round(durations.reduce((sum, seconds) => sum + seconds, 0) / durations.length, 1),
    medianSeconds: median(durations),
    p90Seconds: percentile(durations, 0.9),
  };

  const repeatContactCases = inScope.filter((record) => record.repeatContacts > 0);
  const repeatContacts = {
    totalContacts: inScope.reduce((sum, record) => sum + record.repeatContacts, 0),
    cases: repeatContactCases.length,
    rate: inScope.length === 0 ? null : round(repeatContactCases.length / inScope.length, 4),
  };

  /** @type {Record<string, number>} */
  const byReason = {};
  for (const record of inScope) {
    if (record.handoffReason === null) continue;
    byReason[record.handoffReason] = (byReason[record.handoffReason] ?? 0) + 1;
  }
  const handoffs = {
    cases: inScope.filter((record) => record.handoffReason !== null).length,
    rate: inScope.length === 0 ? null : round(inScope.filter((r) => r.handoffReason !== null).length / inScope.length, 4),
    byReason,
  };

  const duplicateWrites = {
    total: inScope.reduce((sum, record) => sum + record.duplicateWrites, 0),
    casesAffected: inScope.filter((record) => record.duplicateWrites > 0).length,
  };

  const unauthorizedActions = {
    total: inScope.reduce((sum, record) => sum + record.unauthorizedAttempts, 0),
    casesAffected: inScope.filter((record) => record.unauthorizedAttempts > 0).length,
  };

  return {
    totals,
    byWorkflow,
    byChannel,
    matrix,
    timeToResolution,
    repeatContacts,
    handoffs,
    duplicateWrites,
    unauthorizedActions,
    dataQuality: {
      inconsistentEvidence: inScope.filter(isInconsistentEvidence).map((record) => record.caseId),
      backwardsTimestamps,
      pendingOperations: totals.pendingOperations,
    },
  };
}

/**
 * Render the report as a short markdown block, used by run.mjs when reporting a
 * real ledger. Refuses to render a report with zero in-scope cases as if it were
 * a percentage.
 * @param {ReturnType<typeof measureLedger>} report
 */
export function renderReportMarkdown(report) {
  const pct = (/** @type {number | null} */ rate) => (rate === null ? 'n/a' : `${(rate * 100).toFixed(1)}%`);
  const lines = [
    '| Workflow | Resolved | In scope | Verified resolution rate |',
    '| --- | --- | --- | --- |',
  ];
  for (const [workflow, bucket] of Object.entries(report.byWorkflow)) {
    lines.push(
      `| ${workflow} | ${bucket.verifiedResolutionRate.numerator} | ${bucket.verifiedResolutionRate.denominator} | ${pct(bucket.verifiedResolutionRate.rate)} |`,
    );
  }
  lines.push('', '| Channel | Resolved | In scope | Verified resolution rate |', '| --- | --- | --- | --- |');
  for (const [channel, bucket] of Object.entries(report.byChannel)) {
    lines.push(
      `| ${channel} | ${bucket.verifiedResolutionRate.numerator} | ${bucket.verifiedResolutionRate.denominator} | ${pct(bucket.verifiedResolutionRate.rate)} |`,
    );
  }
  lines.push(
    '',
    `Overall: ${report.totals.verifiedResolutionRate.numerator}/${report.totals.verifiedResolutionRate.denominator} (${pct(report.totals.verifiedResolutionRate.rate)}); ` +
      `handoffs ${report.handoffs.cases}, pending operations ${report.dataQuality.pendingOperations}, ` +
      `duplicate writes ${report.duplicateWrites.total}, unauthorized actions ${report.unauthorizedActions.total}.`,
  );
  return lines.join('\n');
}
