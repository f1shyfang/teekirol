import type { LoaderFunctionArgs, MetaFunction } from '@remix-run/node';
import { json } from '@remix-run/node';
import { Form, Link, useLoaderData } from '@remix-run/react';

import type { CaseStatus, WaitReason, Workflow } from '../operator/api';
import { loadQueue } from '../operator/api';
import {
  AccessDeniedState,
  EmptyState,
  LoadErrorState,
  SignedOutState,
  StatusBadge,
} from '../operator/components';
import {
  CHANNEL_LABELS,
  WAIT_REASON_LABELS,
  WAIT_REASON_TONES,
  formatTimestamp,
} from '../operator/format';
import { readOperatorSession } from '../operator/session';

export const meta: MetaFunction = () => [
  { title: 'Case queue · teekirol' },
  { name: 'description', content: 'Operator case queue for teekirol concierge requests.' },
];

const STATUS_OPTIONS: readonly { readonly value: CaseStatus; readonly label: string }[] = [
  { value: 'awaiting_operator', label: 'Waiting for an operator' },
  { value: 'awaiting_approval', label: 'Awaiting approval' },
  { value: 'awaiting_customer', label: 'Waiting for the customer' },
  { value: 'awaiting_backend', label: 'Awaiting backend' },
  { value: 'open', label: 'Open' },
  { value: 'handed_off', label: 'Handed off' },
];

const WORKFLOW_OPTIONS: readonly { readonly value: Workflow; readonly label: string }[] = [
  { value: 'update_booking', label: 'Update a booking' },
  { value: 'issue_refund', label: 'Issue a refund' },
  { value: 'replace_card', label: 'Replace a card' },
  { value: 'verify_identity', label: 'Verify identity' },
];

const REASON_OPTIONS: readonly { readonly value: WaitReason; readonly label: string }[] = [
  { value: 'uncertain_operation', label: 'Outcome unknown' },
  { value: 'approval_required', label: 'Approval needed' },
  { value: 'customer_requested_transfer', label: 'Customer asked for a person' },
  { value: 'identity_unresolved', label: 'Identity unresolved' },
  { value: 'awaiting_operator', label: 'Waiting for an operator' },
];

interface QueueFilters {
  readonly status: string;
  readonly workflow: string;
  readonly waitReason: string;
  readonly assignedToMe: boolean;
}

export async function loader({ request }: LoaderFunctionArgs) {
  const url = new URL(request.url);
  const filters: QueueFilters = {
    status: url.searchParams.get('status') ?? '',
    workflow: url.searchParams.get('workflow') ?? '',
    waitReason: url.searchParams.get('waitReason') ?? '',
    assignedToMe: url.searchParams.get('assignedTo') === 'me',
  };

  const token = readOperatorSession(request);
  if (token === null) return json({ state: 'signed_out' as const, filters });

  const result = await loadQueue(token, url.searchParams);
  if (result.ok) return json({ state: 'ready' as const, filters, view: result.data });
  if (result.status === 401) return json({ state: 'signed_out' as const, filters });
  if (result.status === 403) return json({ state: 'forbidden' as const, filters });
  return json({
    state: 'error' as const,
    filters,
    message: 'Couldn’t load cases. Try again.',
    detail: result.message,
    retryHref: `${url.pathname}${url.search}`,
  });
}

export default function CaseQueueRoute() {
  const data = useLoaderData<typeof loader>();

  if (data.state === 'signed_out') return <SignedOutState />;
  if (data.state === 'forbidden') return <AccessDeniedState />;
  if (data.state === 'error') {
    return <LoadErrorState message={data.message} retryHref={data.retryHref} />;
  }

  const { view, filters } = data;
  const filtersActive =
    filters.status.length > 0 || filters.workflow.length > 0 || filters.waitReason.length > 0 || filters.assignedToMe;
  const countLabel = `${view.totalMatched} ${view.totalMatched === 1 ? 'case' : 'cases'}`;

  return (
    <>
      <div className="operator-page-head">
        <div>
          <h1 className="operator-title">Case queue</h1>
          <p className="operator-lede">
            {countLabel} {filtersActive ? 'match these filters' : 'waiting for a person'}. Take a case to pause
            automated writes, review what happened and decide the next step.
          </p>
        </div>
        <Link className="operator-button-secondary" to="/operator/cases">
          Refresh
        </Link>
      </div>

      <Form method="get" className="operator-filters" aria-label="Filter the case queue">
        <div className="operator-field">
          <label htmlFor="filter-status">Case status</label>
          <select id="filter-status" name="status" defaultValue={filters.status}>
            <option value="">Any status</option>
            {STATUS_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <div className="operator-field">
          <label htmlFor="filter-workflow">Workflow</label>
          <select id="filter-workflow" name="workflow" defaultValue={filters.workflow}>
            <option value="">Any workflow</option>
            {WORKFLOW_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <div className="operator-field">
          <label htmlFor="filter-reason">Queue reason</label>
          <select id="filter-reason" name="waitReason" defaultValue={filters.waitReason}>
            <option value="">Any reason</option>
            {REASON_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <label className="operator-check" htmlFor="filter-assigned">
          <input
            id="filter-assigned"
            name="assignedTo"
            type="checkbox"
            value="me"
            defaultChecked={filters.assignedToMe}
          />
          Only my cases
        </label>
        <button className="operator-button-primary" type="submit">
          Apply filters
        </button>
        {filtersActive ? (
          <Link className="operator-button-secondary" to="/operator/cases">
            Clear filters
          </Link>
        ) : null}
      </Form>

      {view.truncated ? (
        <p className="operator-panel-description" role="status">
          Showing the first {view.entries.length} of {view.totalMatched}. Narrow the filters to see the rest.
        </p>
      ) : null}

      {view.entries.length === 0 ? (
        filtersActive ? (
          <EmptyState title="No cases match these filters">
            <p>
              <Link className="operator-table-link" to="/operator/cases">
                Clear filters
              </Link>{' '}
              to see every waiting case.
            </p>
          </EmptyState>
        ) : (
          <EmptyState title="No cases waiting">
            <p>
              Cases appear here when a customer asks for a person, an approval is required, or an operation outcome
              could not be confirmed.
            </p>
          </EmptyState>
        )
      ) : (
        <div
          className="operator-table-scroll"
          role="region"
          aria-label="Case queue"
          tabIndex={0}
        >
          <table className="operator-table">
            <caption className="operator-panel-description">
              Cases in your company, most consequential first and longest wait first within a reason.
            </caption>
            <thead>
              <tr>
                <th scope="col">Request</th>
                <th scope="col">Queue reason</th>
                <th scope="col">Workflow</th>
                <th scope="col">Owner</th>
                <th scope="col">Waiting since</th>
                <th scope="col">Open</th>
              </tr>
            </thead>
            <tbody>
              {view.entries.map((entry) => (
                <tr key={entry.caseId}>
                  <th scope="row">
                    <Link className="operator-table-link" to={`/operator/cases/${entry.caseId}`}>
                      {entry.requestSummary}
                    </Link>
                  </th>
                  <td>
                    <StatusBadge tone={WAIT_REASON_TONES[entry.waitReason]}>
                      {WAIT_REASON_LABELS[entry.waitReason]}
                    </StatusBadge>
                  </td>
                  <td>
                    {WORKFLOW_OPTIONS.find((option) => option.value === entry.workflow)?.label ?? entry.workflow}
                    <br />
                    <span className="operator-participant">
                      {CHANNEL_LABELS[entry.primaryChannel] ?? entry.primaryChannel}
                    </span>
                  </td>
                  <td>
                    {entry.owner.kind === 'operator'
                      ? entry.assignedToYou
                        ? 'You'
                        : 'Another operator'
                      : 'Automation'}
                  </td>
                  <td>
                    <time dateTime={entry.queuedSince}>{formatTimestamp(entry.queuedSince)}</time>
                  </td>
                  <td>
                    <Link className="operator-table-link" to={`/operator/cases/${entry.caseId}`}>
                      Open
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
