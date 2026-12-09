import type { LoaderFunctionArgs, MetaFunction } from '@remix-run/node';
import { json } from '@remix-run/node';
import { Link, useLoaderData } from '@remix-run/react';

import type { OverviewView } from '../operator/analytics-api';
import { loadOverview } from '../operator/analytics-api';
import {
  CoveragePanel,
  DriverPanel,
  ProposalList,
  ReadinessPanel,
  ShadowPanel,
  TrendPanel,
  VersionsPanel,
} from '../operator/analytics-components';
import {
  defaultReportInterval,
  intervalLabel,
  isStale,
  shiftReportInterval,
} from '../operator/analytics-format';
import { AccessDeniedState, Alert, LoadErrorState, SignedOutState } from '../operator/components';
import { readOperatorSession } from '../operator/session';

export const meta: MetaFunction = () => [
  { title: 'Coach · teekirol' },
  { name: 'description', content: 'Conversation quality, emerging drivers and shadow billing eligibility.' },
];

/**
 * The Coach overview.
 *
 * The loader asks for two complete UTC weeks explicitly, so the report interval is in the
 * URL rather than guessed by the API. Nothing is rendered from a fallback: a signed-out
 * session, a missing grant and an unreachable store each get their own state, and a partial
 * index is shown as a warning instead of as a complete report.
 */
export async function loader({ request }: LoaderFunctionArgs) {
  const url = new URL(request.url);
  const token = readOperatorSession(request);
  const interval = readInterval(url) ?? defaultReportInterval(new Date());
  if (token === null) return json({ state: 'signed_out' as const, interval });

  const result = await loadOverview(token, interval);
  if (result.ok) return json({ state: 'ready' as const, interval, view: result.data }, { headers: { 'Cache-Control': 'no-store' } });
  if (result.status === 401) return json({ state: 'signed_out' as const, interval });
  if (result.status === 403) return json({ state: 'forbidden' as const, interval });
  return json({
    state: 'error' as const,
    interval,
    message: 'Couldn’t load the Coach report. Try again.',
    detail: result.message,
    retryHref: `${url.pathname}?from=${interval.from}&to=${interval.to}`,
  });
}

export const headers = () => ({ 'Cache-Control': 'no-store' });

function readInterval(url: URL): { readonly from: string; readonly to: string } | null {
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  if (from === null || to === null) return null;
  if (Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) return null;
  if (Date.parse(from) >= Date.parse(to)) return null;
  return { from, to };
}

function href(interval: { readonly from: string; readonly to: string }): string {
  return `/operator/coach?from=${encodeURIComponent(interval.from)}&to=${encodeURIComponent(interval.to)}`;
}

export default function CoachOverviewRoute() {
  const data = useLoaderData<typeof loader>();

  if (data.state === 'signed_out') return <SignedOutState />;
  if (data.state === 'forbidden') {
    return (
      <>
        <div className="operator-page-head">
          <div>
            <h1 className="operator-title">Coach</h1>
          </div>
        </div>
        <Alert tone="danger" title="You do not have Coach analytics access">
          <p>Reading this report is a separate grant from ordinary case access. Ask your administrator to review it.</p>
        </Alert>
      </>
    );
  }
  if (data.state === 'error') {
    return <LoadErrorState message={data.message} retryHref={data.retryHref} />;
  }

  const view: OverviewView = data.view;
  const interval = data.interval;
  const previous = shiftReportInterval(interval, -2);
  const next = shiftReportInterval(interval, 2);

  return (
    <>
      <div className="operator-page-head">
        <div>
          <h1 className="operator-title">Coach</h1>
          <p className="operator-lede">
            {intervalLabel(interval)}. Which conversations were reviewed, which problems are growing, and which
            tickets have a verified outcome under the billing agreement.
          </p>
        </div>
        <div className="operator-actions">
          <Link className="operator-button-secondary" to={href(previous)}>
            Previous two weeks
          </Link>
          <Link className="operator-button-secondary" to={href(next)}>
            Next two weeks
          </Link>
          <Link className="operator-button-secondary" to={href(interval)}>
            Refresh
          </Link>
        </div>
      </div>

      {isStale(view.readiness) ? (
        <Alert tone="warning" title="This report is not complete">
          <p>
            Counts are what the index held at the watermark, not a settled population. The panels below name what is
            outstanding.
          </p>
        </Alert>
      ) : null}

      {view.coverage.cases.total === 0 && view.coverage.provisional.total === 0 ? (
        <Alert tone="info" title="No conversation in this interval">
          <p>Pick another two-week interval, or check that chat and the other channels have been used since the scan.</p>
        </Alert>
      ) : null}

      <ReadinessPanel readiness={view.readiness} />
      <CoveragePanel coverage={view.coverage} />
      <TrendPanel trend={view.trend} />
      <DriverPanel drivers={view.drivers} trend={view.trend} />
      <ShadowPanel shadow={view.shadow} />
      <ProposalList proposals={view.proposals} />
      <VersionsPanel versions={view.versions} asOf={view.asOf} />
    </>
  );
}
