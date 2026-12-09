import { Link } from '@remix-run/react';

import type {
  CoverageView,
  DriverView,
  ProofView,
  ProposalSummaryView,
  ReadinessView,
  ShadowLedgerEntryView,
  ShadowView,
  TrendView,
  VersionView,
  WindowView,
} from './analytics-api';
import {
  CRITERION_REASON_LABELS,
  CRITERION_STATE_LABELS,
  HANDLING_LABELS,
  PROPOSAL_STATE_LABELS,
  PROPOSAL_STATE_TONES,
  READINESS_LABELS,
  READINESS_REASON_LABELS,
  READINESS_TONES,
  RANKING_SUPPRESSION_LABELS,
  SHADOW_STATE_LABELS,
  SHADOW_STATE_TONES,
  TOPIC_STATE_LABELS,
  TOPIC_STATE_TONES,
  TOPIC_UNKNOWN_REASON_LABELS,
  UNSCORED_REASON_LABELS,
  WINDOW_BLOCKING_LABELS,
  combinedWorkload,
  countChange,
  coverageLine,
  driverThresholdNote,
  gateLabels,
  rankingNote,
  readinessLine,
  scoreText,
  shareChange,
  unscoredBreakdown,
  windowLine,
  withheldNote,
} from './analytics-format';
import type { CriterionView, SubjectView } from './analytics-api';
import { Panel, StatusBadge, EmptyState } from './components';
import { CHANNEL_LABELS, formatTimestamp, titleCase } from './format';

/**
 * Coach panels, built from the console's own primitives.
 *
 * `packages/ui` still exports nothing, so these reuse the local `Panel`, `StatusBadge` and
 * `DataList` the rest of the console renders rather than introducing a second visual
 * language. Class names stay namespaced `coach-*` for the few shapes these panels add.
 */

/** One bounded citation: what was read, at which revision, and the span or fields compared. */
export function ProofChip({ proof }: { proof: ProofView }) {
  const detail =
    proof.span !== undefined
      ? `characters ${proof.span.start}–${proof.span.end}`
      : proof.structured === undefined
        ? 'structured fields'
        : Object.entries(proof.structured)
            .map(([key, value]) => `${titleCase(key)}: ${String(value)}`)
            .join(' · ');
  return (
    <li className="coach-proof">
      <span className="coach-proof-source">{titleCase(proof.source)}</span> <span className="operator-code">{proof.sourceId}</span>{' '}
      <span className="coach-proof-detail">v{proof.sourceVersion} · {detail}</span>
    </li>
  );
}

export function ProofList({ proof, label }: { proof: readonly ProofView[]; label: string }) {
  if (proof.length === 0) {
    return (
      <p className="operator-field-help">
        {label} cites no evidence, so the finding is not shown as a proof.
      </p>
    );
  }
  return (
    <ul className="coach-proof-list" aria-label={label}>
      {proof.map((entry, index) => (
        <ProofChip key={`${entry.source}:${entry.sourceId}:${index}`} proof={entry} />
      ))}
    </ul>
  );
}

export function ReadinessPanel({ readiness }: { readiness: ReadinessView }) {
  return (
    <Panel
      id="coach-readiness"
      title="Index state"
      description={`Read at ${formatTimestamp(readiness.asOf)}.`}
      action={<StatusBadge tone={READINESS_TONES[readiness.state]}>{READINESS_LABELS[readiness.state]}</StatusBadge>}
    >
      <p className="operator-lede">{readinessLine(readiness)}</p>
      {readiness.reasons.length === 0 ? null : (
        <ul className="operator-list">
          {readiness.reasons.map((reason) => (
            <li key={reason} className="coach-list-row">
              {READINESS_REASON_LABELS[reason] ?? titleCase(reason)}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function CoverageCountRow({ label, counts }: { label: string; counts: CoverageView['cases'] | CoverageView['provisional'] }) {
  return (
    <div className="coach-metric">
      <p className="coach-metric-label">{label}</p>
      <p className="coach-metric-value">{coverageLine(counts)}</p>
      {'meanScore' in counts && counts.meanScore !== null ? (
        <p className="operator-field-help">
          Mean {counts.meanScore.score.toFixed(1)} over {counts.meanScore.sampleSize} scored cases on rubric{' '}
          {counts.meanScore.rubricVersion}.
        </p>
      ) : null}
      {unscoredBreakdown(counts).length === 0 ? null : (
        <p className="operator-field-help">Not scored: {unscoredBreakdown(counts).join(' · ')}.</p>
      )}
    </div>
  );
}

/**
 * Coverage: the case cohort, the provisional panel beside it, and the combined workload.
 *
 * The two populations are never added together silently, and the combination is stated as
 * a numerator over a denominator so a reader can check it.
 */
export function CoveragePanel({ coverage }: { coverage: CoverageView }) {
  const channels = Object.entries(coverage.cases.byChannel).filter(([, count]) => count > 0);
  const handling = Object.entries(coverage.cases.handling).filter(([, count]) => count > 0);
  return (
    <Panel
      id="coach-coverage"
      title="Coverage"
      description="Every persisted conversation in the cohort, and the unclaimed messages that are not cases yet."
    >
      <div className="coach-metrics">
        <CoverageCountRow label="Cases" counts={coverage.cases} />
        <CoverageCountRow label="Unclaimed messages" counts={coverage.provisional} />
        <div className="coach-metric">
          <p className="coach-metric-label">Combined workload</p>
          <p className="coach-metric-value">{combinedWorkload(coverage)}</p>
          <p className="operator-field-help">Scored cases and scored unclaimed messages over both populations.</p>
        </div>
      </div>

      <dl className="operator-data coach-details">
        <div className="operator-data-row">
          <dt>Backfill</dt>
          <dd>{coverage.backfill === 'complete' ? 'Complete' : 'Incomplete — counts are a lower bound'}</dd>
        </div>
        <div className="operator-data-row">
          <dt>Primary channel</dt>
          <dd>{channels.length === 0 ? 'None' : channels.map(([channel, count]) => `${CHANNEL_LABELS[channel] ?? channel}: ${count}`).join(' · ')}</dd>
        </div>
        <div className="operator-data-row">
          <dt>Channels touched</dt>
          <dd>
            {coverage.cases.touchedChannels.length === 0
              ? 'None recorded'
              : coverage.cases.touchedChannels.map((entry) => `${CHANNEL_LABELS[entry.channel] ?? entry.channel}: ${entry.count}`).join(' · ')}
          </dd>
        </div>
        <div className="operator-data-row">
          <dt>Handling</dt>
          <dd>{handling.length === 0 ? 'None' : handling.map(([bucket, count]) => `${HANDLING_LABELS[bucket] ?? titleCase(bucket)}: ${count}`).join(' · ')}</dd>
        </div>
        <div className="operator-data-row">
          <dt>Channel wiring</dt>
          <dd>
            {coverage.channels
              .map((entry) => `${CHANNEL_LABELS[entry.channel] ?? entry.channel} ${entry.wired ? 'wired' : 'not wired'}`)
              .join(' · ')}
          </dd>
        </div>
      </dl>
    </Panel>
  );
}

function WindowSummaryPanel({ view }: { view: WindowView }) {
  return (
    <div className="coach-window">
      <div className="coach-window-head">
        <h3 className="coach-window-title">{view.label === 'prior' ? 'Prior week' : 'This week'}</h3>
        <StatusBadge tone={view.ready ? 'success' : 'warning'}>{view.ready ? 'Reconciled' : 'Not settled'}</StatusBadge>
      </div>
      <p className="operator-field-help">
        {formatTimestamp(view.window.from)} to {formatTimestamp(view.window.to)} · taxonomy {view.mapping.version}
      </p>
      <p className="coach-metric-value">{windowLine(view)}</p>
      <dl className="operator-data coach-details">
        <div className="operator-data-row">
          <dt>Terminal assignments</dt>
          <dd>{view.terminal}</dd>
        </div>
        <div className="operator-data-row">
          <dt>Pending or stale</dt>
          <dd>{view.pending + view.stale + view.missing}</dd>
        </div>
        <div className="operator-data-row">
          <dt>Unknown, ambiguous, insufficient</dt>
          <dd>
            {view.unknown} · {view.ambiguous} · {view.insufficient}
          </dd>
        </div>
        <div className="operator-data-row">
          <dt>Share denominator</dt>
          <dd>{view.denominator ?? 'Unavailable until the window is ready'}</dd>
        </div>
      </dl>
      {view.empty ? <p className="operator-field-help">No tickets were created in this window, so its share is undefined.</p> : null}
      {view.blocking.length === 0 ? null : (
        <p className="operator-field-help">
          Blocking ranking: {view.blocking.map((reason) => WINDOW_BLOCKING_LABELS[reason] ?? titleCase(reason)).join('; ')}.
        </p>
      )}
    </div>
  );
}

/** Both windows, side by side, with the threshold and the mapping they were read under. */
export function TrendPanel({ trend }: { trend: TrendView }) {
  const note = rankingNote(trend);
  return (
    <Panel
      id="coach-trend"
      title="Two-week comparison"
      description={`Created in adjacent complete UTC weeks, read at ${formatTimestamp(trend.watermark)}.`}
    >
      <div className="coach-windows">
        <WindowSummaryPanel view={trend.prior} />
        <WindowSummaryPanel view={trend.current} />
      </div>
      {note === null ? (
        <p className="operator-field-help">
          Ranked by share gain where a topic gained anything, and flagged at {trend.thresholds.minCurrentCount}+ tickets,
          +{trend.thresholds.minCountIncrease} tickets and +{trend.thresholds.minShareGainPp} pp.
        </p>
      ) : (
        <p className="operator-field-help">Not ranked: {note}.</p>
      )}
      {trend.suppressedBy === undefined ? null : (
        <p className="operator-field-help">
          Comparison suppressed: {RANKING_SUPPRESSION_LABELS[trend.suppressedBy] ?? titleCase(trend.suppressedBy)}.
        </p>
      )}
    </Panel>
  );
}

/** One driver, with its counts, its cited cases and the proof beside each of them. */
export function DriverCard({
  driver,
  thresholds,
}: {
  driver: DriverView;
  /** Omitted where the page has no comparison, so no threshold sentence is invented. */
  thresholds?: TrendView['thresholds'];
}) {
  const withheld = withheldNote(driver);
  return (
    <li className="operator-list-item">
      <div className="operator-list-item-head">
        <h3 className="coach-driver-title">{titleCase(driver.topicId)}</h3>
        <StatusBadge tone={driver.flagged ? 'warning' : 'neutral'}>
          {driver.flagged ? 'Flagged driver' : 'Not flagged'}
          {driver.isNew ? ' · new' : ''}
        </StatusBadge>
      </div>
      <p className="coach-metric-value">
        {driver.priorCount} → {driver.currentCount} ({countChange(driver.countChange)} tickets, {shareChange(driver.shareGainPp)} share)
      </p>
      {thresholds === undefined ? null : (
        <p className="operator-field-help">{driverThresholdNote(thresholds, driver)}</p>
      )}
      {driver.observation.length === 0 ? null : <p className="coach-observation">{driver.observation}</p>}
      {driver.investigation.length === 0 ? null : <p className="operator-field-help">Investigate: {driver.investigation}</p>}
      {driver.uncertainty.length === 0 ? null : (
        <p className="operator-field-help">Uncertainty: {driver.uncertainty.join('; ')}.</p>
      )}

      {driver.examples.length === 0 ? (
        <p className="operator-field-help">No cited case is readable with this session.</p>
      ) : (
        <ul className="operator-list">
          {driver.examples.map((example) => (
            <li key={example.caseId} className="coach-example">
              <div className="coach-example-head">
                <Link className="operator-table-link" to={`/operator/coach/cases/${example.caseId}`}>
                  {CHANNEL_LABELS[example.channel] ?? example.channel} · {titleCase(example.workflow)}
                </Link>
                <span className="operator-code">{example.caseId}</span>
              </div>
              <p className="coach-example-statement">{example.statement}</p>
              <ProofList proof={example.proof} label="Evidence behind this example" />
            </li>
          ))}
        </ul>
      )}

      {driver.controls.length === 0 ? null : (
        <details className="operator-details">
          <summary className="operator-details-summary">Offers that produced no finding</summary>
          <ul className="operator-list operator-details-body">
            {driver.controls.map((control) => (
              <li key={control.caseId} className="coach-control">
                <StatusBadge tone={control.kind === 'excluded' ? 'neutral' : 'info'}>
                  {control.kind === 'excluded' ? 'Excluded' : 'Comparable'}
                </StatusBadge>{' '}
                <span>{control.detail}</span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {withheld === null ? null : <p className="operator-field-help">{withheld}</p>}
    </li>
  );
}

export function DriverPanel({ drivers, trend }: { drivers: readonly DriverView[]; trend: TrendView }) {
  if (drivers.length === 0) {
    return (
      <Panel id="coach-drivers" title="Drivers">
        <EmptyState title="No driver to show">
          <p>A driver appears once both weeks settle, a topic meets the threshold, and its cited cases are readable with this session.</p>
        </EmptyState>
      </Panel>
    );
  }
  return (
    <Panel
      id="coach-drivers"
      title="Drivers"
      description="Counts describe association between the topic and the tickets, not a cause."
    >
      <ul className="operator-list">
        {drivers.map((driver) => (
          <DriverCard key={driver.topicId} driver={driver} thresholds={trend.thresholds} />
        ))}
      </ul>
    </Panel>
  );
}

/**
 * The shadow ledger.
 *
 * It is set apart from every other panel because these are eligibility decisions for a
 * separately managed billing agreement, not invoices: the band says so and the wording
 * never says billed, charged or paid.
 */
export function ShadowPanel({ shadow }: { shadow: ShadowView }) {
  const counts = Object.entries(shadow.counts).filter(([, count]) => count > 0);
  return (
    <section className="operator-panel coach-shadow" aria-labelledby="coach-shadow-title">
      <div className="operator-panel-head">
        <div>
          <h2 id="coach-shadow-title" className="operator-panel-title">
            Shadow eligibility ledger
          </h2>
          <p className="operator-panel-description">
            Recorded decisions under the agreement, kept apart from QA. Nothing here is invoiced, credited or paid, and
            no reviewer can waive an exclusion.
          </p>
        </div>
        <div className="operator-panel-action">
          <StatusBadge tone="neutral">{shadow.currentUnits} current shadow units</StatusBadge>
        </div>
      </div>

      {counts.length === 0 ? null : (
        <p className="operator-field-help">
          {counts
            .map(([state, count]) => `${SHADOW_STATE_LABELS[state as keyof typeof SHADOW_STATE_LABELS] ?? titleCase(state)}: ${count}`)
            .join(' · ')}
        </p>
      )}

      {shadow.ledger.length === 0 ? (
        <EmptyState title="No ledger entry is readable">
          <p>Entries appear here for cases you may read.</p>
        </EmptyState>
      ) : (
        <div className="operator-table-scroll" role="region" aria-label="Shadow eligibility history" tabIndex={0}>
          <table className="operator-table">
            <caption className="operator-panel-description">
              One row per recorded revision, newest first. The entitlement key never changes across retries.
            </caption>
            <thead>
              <tr>
                <th scope="col">Case</th>
                <th scope="col">Decision</th>
                <th scope="col">Reasons</th>
                <th scope="col">Gates</th>
                <th scope="col">Revision</th>
                <th scope="col">As of</th>
              </tr>
            </thead>
            <tbody>
              {shadow.ledger.map((entry: ShadowLedgerEntryView) => (
                <tr key={`${entry.caseId}:${entry.revision}`}>
                  <th scope="row">
                    <Link className="operator-table-link" to={`/operator/coach/cases/${entry.caseId}`}>
                      Case
                    </Link>{' '}
                    <span className="operator-code">{entry.caseId}</span>
                  </th>
                  <td>
                    <StatusBadge tone={SHADOW_STATE_TONES[entry.state]}>{SHADOW_STATE_LABELS[entry.state]}</StatusBadge>
                  </td>
                  <td>{entry.reasons.map((reason) => titleCase(reason)).join(', ')}</td>
                  <td className="coach-gates">{gateLabels(entry.gates)}</td>
                  <td>{entry.revision}</td>
                  <td>
                    <time dateTime={entry.asOf}>{formatTimestamp(entry.asOf)}</time>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {shadow.withheldEntries === 0 ? null : (
        <p className="operator-field-help">
          {shadow.withheldEntries} {shadow.withheldEntries === 1 ? 'entry is' : 'entries are'} withheld because you cannot
          read {shadow.withheldEntries === 1 ? 'that case' : 'those cases'}.
        </p>
      )}
    </section>
  );
}

export function ProposalList({ proposals }: { proposals: readonly ProposalSummaryView[] }) {
  return (
    <Panel
      id="coach-proposals"
      title="Coaching drafts"
      description="A proposal becomes a decision only. No prompt, policy, operation or staff record reads it."
    >
      {proposals.length === 0 ? (
        <EmptyState title="No draft yet">
          <p>A draft is created when a flagged driver has provable evidence behind it.</p>
        </EmptyState>
      ) : (
        <ul className="operator-list">
          {proposals.map((proposal) => (
            <li key={proposal.proposalId} className="operator-list-item">
              <div className="operator-list-item-head">
                <h3 className="coach-driver-title">
                  <Link className="operator-table-link" to={`/operator/coach/proposals/${proposal.proposalId}`}>
                    {titleCase(proposal.reasonCode)}
                  </Link>
                </h3>
                <StatusBadge tone={PROPOSAL_STATE_TONES[proposal.state] ?? 'neutral'}>
                  {PROPOSAL_STATE_LABELS[proposal.state] ?? titleCase(proposal.state)}
                </StatusBadge>
              </div>
              <p className="operator-field-help">
                {proposal.patternId}/{proposal.patternVersion} · driver {titleCase(proposal.driverTopicId)} · revision{' '}
                {proposal.revision} · updated {formatTimestamp(proposal.updatedAt)}
              </p>
              <p className="operator-field-help">
                Supporting cases you may read: {proposal.supportingCaseIds.length}
                {proposal.withheldSupportingCases === 0
                  ? ''
                  : ` · withheld: ${proposal.withheldSupportingCases}`}
              </p>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

export function VersionsPanel({ versions, asOf }: { versions: readonly VersionView[]; asOf: string }) {
  return (
    <Panel id="coach-versions" title="Versions" description={`The report is as of ${formatTimestamp(asOf)}.`}>
      {versions.length === 0 ? (
        <p className="operator-field-help">No definition is pinned for this report.</p>
      ) : (
        <dl className="operator-data">
          {versions.map((version) => (
            <div key={`${version.kind}:${version.id}`} className="operator-data-row">
              <dt>{titleCase(version.kind)}</dt>
              <dd>
                <span className="operator-code">{version.id}</span> v{version.version} from{' '}
                {formatTimestamp(version.effectiveFrom)}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </Panel>
  );
}

export function CriterionTable({ assessment }: { assessment: NonNullable<SubjectView['assessment']> }) {
  return (
    <div className="operator-table-scroll" role="region" aria-label="QA criteria" tabIndex={0}>
      <table className="operator-table">
        <caption className="operator-panel-description">
          Rubric {assessment.rubric.id} v{assessment.rubric.version} · evaluator {assessment.evaluator.build} · language{' '}
          {assessment.evaluator.language}
        </caption>
        <thead>
          <tr>
            <th scope="col">Criterion</th>
            <th scope="col">Result</th>
            <th scope="col">Reason</th>
            <th scope="col">Evidence</th>
          </tr>
        </thead>
        <tbody>
          {assessment.findings.map((finding: CriterionView) => (
            <tr key={finding.criterionId}>
              <th scope="row">{titleCase(finding.criterionId)}</th>
              <td>
                <StatusBadge tone={finding.state === 'scored' ? 'success' : finding.state === 'unknown' ? 'warning' : 'neutral'}>
                  {finding.state === 'scored'
                    ? `${finding.score} / 2`
                    : CRITERION_STATE_LABELS[finding.state] ?? titleCase(finding.state)}
                </StatusBadge>
              </td>
              <td>{CRITERION_REASON_LABELS[finding.reason] ?? titleCase(finding.reason)}</td>
              <td>
                <ProofList proof={finding.evidence} label={`Evidence for ${finding.criterionId}`} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * One ticket's shadow side: its current entitlement and the recorded revisions.
 *
 * It is the same record the overview's ledger shows, scoped to this case, and it is marked
 * as shadow in the same way: these are eligibility decisions under a separately managed
 * agreement, not invoices.
 */
export function CaseShadowPanel({ subject }: { subject: SubjectView }) {
  const entitlement = subject.entitlement;
  return (
    <section className="operator-panel coach-shadow" aria-labelledby="coach-case-shadow-title">
      <div className="operator-panel-head">
        <div>
          <h2 id="coach-case-shadow-title" className="operator-panel-title">
            Shadow eligibility
          </h2>
          <p className="operator-panel-description">
            Recorded decisions for this ticket under the billing agreement. Nothing here is invoiced, credited or paid.
          </p>
        </div>
        <div className="operator-panel-action">
          {entitlement === null ? (
            <StatusBadge tone="neutral">No entitlement</StatusBadge>
          ) : (
            <StatusBadge tone={SHADOW_STATE_TONES[entitlement.state]}>{SHADOW_STATE_LABELS[entitlement.state]}</StatusBadge>
          )}
        </div>
      </div>

      {entitlement === null ? (
        <EmptyState title="No shadow decision yet">
          <p>A decision is recorded once the case is screened, whether or not the outcome class is covered.</p>
        </EmptyState>
      ) : (
        <dl className="operator-data">
          <div className="operator-data-row">
            <dt>Units</dt>
            <dd>{entitlement.unitCount}</dd>
          </div>
          <div className="operator-data-row">
            <dt>Agreement</dt>
            <dd>v{entitlement.agreementVersion} · revision {entitlement.revision}</dd>
          </div>
          <div className="operator-data-row">
            <dt>Observation deadline</dt>
            <dd>
              {entitlement.observationDeadline === undefined
                ? 'Not running'
                : formatTimestamp(entitlement.observationDeadline)}
            </dd>
          </div>
          <div className="operator-data-row">
            <dt>Updated</dt>
            <dd>{formatTimestamp(entitlement.updatedAt)}</dd>
          </div>
        </dl>
      )}

      {subject.ledger.length === 0 ? null : (
        <div className="operator-table-scroll" role="region" aria-label="Shadow eligibility history for this case" tabIndex={0}>
          <table className="operator-table">
            <caption className="operator-panel-description">One row per recorded revision, newest first.</caption>
            <thead>
              <tr>
                <th scope="col">Decision</th>
                <th scope="col">Reasons</th>
                <th scope="col">Gates</th>
                <th scope="col">Revision</th>
                <th scope="col">As of</th>
              </tr>
            </thead>
            <tbody>
              {subject.ledger.map((entry) => (
                <tr key={`${entry.caseId}:${entry.revision}`}>
                  <th scope="row">
                    <StatusBadge tone={SHADOW_STATE_TONES[entry.state]}>{SHADOW_STATE_LABELS[entry.state]}</StatusBadge>
                  </th>
                  <td>{entry.reasons.map((reason) => titleCase(reason)).join(', ')}</td>
                  <td className="coach-gates">{gateLabels(entry.gates)}</td>
                  <td>{entry.revision}</td>
                  <td>
                    <time dateTime={entry.asOf}>{formatTimestamp(entry.asOf)}</time>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** The QA result, its total and the reason there is no total. */
export function AssessmentPanel({ subject }: { subject: SubjectView }) {
  return (
    <Panel
      id="coach-assessment"
      title="QA assessment"
      description={`Revision ${subject.assessment?.revision ?? '—'} · review revision ${subject.assessment?.reviewRevision ?? '—'} · as of ${formatTimestamp(subject.asOf)}`}
      action={
        subject.stale ? <StatusBadge tone="warning">Evidence has changed</StatusBadge> : <StatusBadge tone="success">Current</StatusBadge>
      }
    >
      {subject.assessment === null ? (
        <EmptyState title="No assessment yet">
          <p>{subject.stale ? 'The evidence moved and a fresh assessment is queued.' : 'A job has not produced a result for this ticket.'}</p>
        </EmptyState>
      ) : (
        <>
          <p className="coach-metric-value">{scoreText(subject.assessment.total)}</p>
          {subject.assessment.total.kind === 'unscored' ? (
            <p className="operator-field-help">
              {UNSCORED_REASON_LABELS[subject.assessment.total.reason] ?? titleCase(subject.assessment.total.reason)}. The
              findings are kept; no total is published.
            </p>
          ) : null}
          <CriterionTable assessment={subject.assessment} />
        </>
      )}
    </Panel>
  );
}

/** The ticket's driver, which is separate from its QA result. */
export function TopicPanel({ subject }: { subject: SubjectView }) {
  const assignment = subject.assignment;
  return (
    <Panel id="coach-topic" title="Driver">
      {assignment === null ? (
        <EmptyState title="Not classified yet">
          <p>A topic result is written when the taxonomy job runs for this ticket.</p>
        </EmptyState>
      ) : (
        <>
          <div className="operator-list-item-head">
            <p className="coach-metric-value">
              {assignment.state === 'assigned' ? titleCase(assignment.primaryTopicId ?? '') : TOPIC_STATE_LABELS[assignment.state]}
            </p>
            <StatusBadge tone={TOPIC_STATE_TONES[assignment.state]}>{TOPIC_STATE_LABELS[assignment.state]}</StatusBadge>
          </div>
          <p className="operator-field-help">
            Taxonomy {assignment.taxonomy.id} v{assignment.taxonomy.version} · revision {assignment.revision} ·{' '}
            {formatTimestamp(assignment.assignedAt)}
            {assignment.unknownReason === undefined
              ? ''
              : ` · ${TOPIC_UNKNOWN_REASON_LABELS[assignment.unknownReason] ?? titleCase(assignment.unknownReason)}`}
          </p>
          {(assignment.secondaryTopicIds?.length ?? 0) === 0 ? null : (
            <p className="operator-field-help">Secondary topics: {assignment.secondaryTopicIds?.map(titleCase).join(', ')}</p>
          )}
          {assignment.candidates.length === 0 ? null : (
            <ul className="operator-list">
              {assignment.candidates.map((candidate) => (
                <li key={candidate.topicId} className="coach-candidate">
                  <span className="operator-code">{candidate.topicId}</span>
                  {candidate.phrase === undefined ? null : <span> “{candidate.phrase}”</span>}
                  {candidate.span === undefined ? null : (
                    <span className="coach-proof-detail">
                      {' '}
                      characters {candidate.span.start}–{candidate.span.end}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {subject.overrides.length === 0 ? null : (
        <details className="operator-details">
          <summary className="operator-details-summary">Reviewer overrides</summary>
          <ul className="operator-list operator-details-body">
            {subject.overrides.map((override) => (
              <li key={override.overrideId} className="coach-candidate">
                <StatusBadge tone={TOPIC_STATE_TONES[override.state]}>{TOPIC_STATE_LABELS[override.state]}</StatusBadge>{' '}
                {override.topicId === undefined ? null : <span className="operator-code">{override.topicId}</span>}{' '}
                <span>{override.reason}</span>{' '}
                <span className="operator-field-help">{formatTimestamp(override.createdAt)}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </Panel>
  );
}

export function SubjectMetaPanel({ subject }: { subject: SubjectView }) {
  return (
    <Panel id="coach-subject" title="Ticket">
      <dl className="operator-data">
        <div className="operator-data-row">
          <dt>Subject</dt>
          <dd>
            {subject.subject.kind === 'case' ? (
              <>
                Case <span className="operator-code">{subject.subject.caseId}</span>
              </>
            ) : (
              <>
                Unclaimed message <span className="operator-code">{subject.subject.messageId}</span>
              </>
            )}
          </dd>
        </div>
        <div className="operator-data-row">
          <dt>Handling</dt>
          <dd>{subject.handling === null ? 'Not recorded' : HANDLING_LABELS[subject.handling] ?? titleCase(subject.handling)}</dd>
        </div>
        <div className="operator-data-row">
          <dt>Evidence generation</dt>
          <dd>{subject.evidenceGeneration}</dd>
        </div>
        <div className="operator-data-row">
          <dt>As of</dt>
          <dd>
            <time dateTime={subject.asOf}>{formatTimestamp(subject.asOf)}</time>
            {subject.truncated ? ' · history truncated at the page limit' : ''}
          </dd>
        </div>
      </dl>
    </Panel>
  );
}

export function StatusLegend() {
  return (
    <p className="operator-field-help">
      Scored means every applicable criterion was assessable. Pending means work is queued or running. Not scored names the
      reason, and a finding is never turned into a failing score by missing evidence.
    </p>
  );
}
