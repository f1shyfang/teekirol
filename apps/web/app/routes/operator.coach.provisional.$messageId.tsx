import type { LoaderFunctionArgs, MetaFunction } from '@remix-run/node';
import { json } from '@remix-run/node';
import { Link, useLoaderData } from '@remix-run/react';

import type { SubjectView } from '../operator/analytics-api';
import { loadProvisional } from '../operator/analytics-api';
import { AssessmentPanel, StatusLegend, SubjectMetaPanel, TopicPanel, VersionsPanel } from '../operator/analytics-components';
import { Alert, LoadErrorState, SignedOutState } from '../operator/components';
import { readOperatorSession } from '../operator/session';

export const meta: MetaFunction = () => [
  { title: 'Unclaimed conversation · teekirol Coach' },
  { name: 'description', content: 'Coach analytics for an inbound message that no case has claimed.' },
];

/**
 * One unclaimed message's analytics.
 *
 * This is a separate route because it is a separate grant: reading provisional evidence
 * requires a grant that names the message, and the API refuses anything else. The page is
 * read-only — an unlinked message has no case to review, hold or bill — and no case evidence
 * is reachable through it.
 */
export async function loader({ request, params }: LoaderFunctionArgs) {
  const messageId = params.messageId ?? '';
  const token = readOperatorSession(request);
  if (token === null) return json({ state: 'signed_out' as const });

  const result = await loadProvisional(token, messageId);
  if (result.ok) return json({ state: 'ready' as const, view: result.data }, { headers: { 'Cache-Control': 'no-store' } });
  if (result.status === 401) return json({ state: 'signed_out' as const });
  if (result.status === 403) return json({ state: 'forbidden' as const });
  if (result.status === 404) return json({ state: 'not_found' as const });
  return json({
    state: 'error' as const,
    message: 'Couldn’t load this conversation. Try again.',
    retryHref: `/operator/coach/provisional/${encodeURIComponent(messageId)}`,
  });
}

export const headers = () => ({ 'Cache-Control': 'no-store' });

export default function CoachProvisionalRoute() {
  const data = useLoaderData<typeof loader>();

  if (data.state === 'signed_out') return <SignedOutState />;
  if (data.state === 'forbidden') {
    return (
      <>
        <div className="operator-page-head">
          <div>
            <h1 className="operator-title">Unclaimed conversation</h1>
          </div>
        </div>
        <Alert tone="danger" title="You do not have access to this conversation">
          <p>Reading a message that no case has claimed is a separate grant, and it names the messages it covers.</p>
        </Alert>
      </>
    );
  }
  if (data.state === 'not_found') {
    return (
      <>
        <div className="operator-page-head">
          <div>
            <h1 className="operator-title">Conversation not found</h1>
            <p className="operator-lede">This company has no unclaimed message with that id.</p>
          </div>
        </div>
        <p>
          <Link className="operator-table-link" to="/operator/coach">
            Back to Coach
          </Link>
        </p>
      </>
    );
  }
  if (data.state === 'error') return <LoadErrorState message={data.message} retryHref={data.retryHref} />;

  const subject: SubjectView = data.view;

  return (
    <>
      <div className="operator-crumbs">
        <Link to="/operator/coach">Coach</Link>
      </div>

      <div className="operator-page-head">
        <div>
          <h1 className="operator-title">Unclaimed conversation</h1>
          <p className="operator-lede">
            Message{' '}
            <span className="operator-code">
              {subject.subject.kind === 'provisional' ? subject.subject.messageId : ''}
            </span>
          </p>
        </div>
      </div>

      <Alert tone="info" title="No case has claimed this message">
        <p>
          Its topic is assessed from this message alone. Case-dependent criteria, holds and billing eligibility stay
          withheld until it is attached to a case.
        </p>
      </Alert>

      <SubjectMetaPanel subject={subject} />
      <AssessmentPanel subject={subject} />
      <TopicPanel subject={subject} />
      <StatusLegend />
      <VersionsPanel versions={subject.versions} asOf={subject.asOf} />
    </>
  );
}
