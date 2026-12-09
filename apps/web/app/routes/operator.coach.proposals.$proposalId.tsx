import { randomUUID } from 'node:crypto';

import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from '@remix-run/node';
import { json } from '@remix-run/node';
import { Form, Link, useActionData, useLoaderData, useNavigation } from '@remix-run/react';
import type { ReactNode } from 'react';

import type { ApiResult } from '../operator/api';
import type { ProposalView, ReviewReceiptView } from '../operator/analytics-api';
import { loadProposal, reviewProposal, reviseProposal } from '../operator/analytics-api';
import { DriverCard, ProofList } from '../operator/analytics-components';
import { DISPOSITION_LABELS, PROPOSAL_STATE_LABELS, PROPOSAL_STATE_TONES } from '../operator/analytics-format';
import { AccessDeniedState, Alert, LoadErrorState, Panel, SignedOutState, StatusBadge } from '../operator/components';
import { formatTimestamp, titleCase } from '../operator/format';
import { readOperatorSession } from '../operator/session';

export const meta: MetaFunction = () => [
  { title: 'Coaching draft · teekirol' },
  { name: 'description', content: 'One coaching draft, its evidence and the review decision it needs.' },
];

/**
 * One coaching proposal revision.
 *
 * The draft is one text that cites several cases, so the API either publishes it whole or
 * withholds it: when any cited case is outside this session's case access, `text` is null
 * and the review form is absent. The decision binds the revision and evidence generation
 * shown here plus a request key generated for this render, so a racing or retried request
 * cannot decide a different revision.
 */
export async function loader({ request, params }: LoaderFunctionArgs) {
  const proposalId = params.proposalId ?? '';
  const token = readOperatorSession(request);
  if (token === null) return json({ state: 'signed_out' as const });

  const result = await loadProposal(token, proposalId);
  if (result.ok) return json({ state: 'ready' as const, view: result.data, requestKey: `coach-${randomUUID()}` }, { headers: { 'Cache-Control': 'no-store' } });
  if (result.status === 401) return json({ state: 'signed_out' as const });
  if (result.status === 403) return json({ state: 'forbidden' as const });
  if (result.status === 404) return json({ state: 'not_found' as const });
  return json({
    state: 'error' as const,
    message: 'Couldn’t load this draft. Try again.',
    retryHref: `/operator/coach/proposals/${encodeURIComponent(proposalId)}`,
  });
}

export const headers = () => ({ 'Cache-Control': 'no-store' });

export async function action({ request, params }: ActionFunctionArgs) {
  const token = readOperatorSession(request);
  if (token === null) return json({ state: 'signed_out' as const });

  const proposalId = params.proposalId ?? '';
  const form = await request.formData();
  const decision = text(form, 'decision');
  const revision = Number(text(form, 'revision'));
  const evidenceGeneration = Number(text(form, 'evidenceGeneration'));
  const evidenceRevision = text(form, 'evidenceRevision');
  const requestKey = text(form, 'requestKey');
  const reason = text(form, 'reason');

  if (!Number.isInteger(revision) || revision < 1 || !Number.isInteger(evidenceGeneration) || evidenceGeneration < 1) {
    return json({ problem: 'Reload the draft: the revision this form was built from is missing.' });
  }
  if (requestKey.length === 0 || !/^sha256:[0-9a-f]{64}$/.test(evidenceRevision)) {
    return json({ problem: 'Reload the draft to review the current evidence.' });
  }
  if (text(form, 'intent') === 'revise') {
    const recommendation = text(form, 'recommendation');
    const trialMetric = text(form, 'trialMetric');
    if (recommendation.length === 0 || trialMetric.length === 0) {
      return json({ problem: 'Complete the revised recommendation and trial metric.' });
    }
    const saved = await reviseProposal(token, proposalId, {
      revision, evidenceGeneration, evidenceRevision, requestKey, recommendation, trialMetric,
    });
    if (saved.ok) return json({ notice: 'Revision submitted for review.', tone: 'success' as const });
    if (saved.status === 401) return json({ state: 'signed_out' as const });
    return json({ problem: saved.detail ?? saved.message });
  }
  if (decision !== 'accept' && decision !== 'reject' && decision !== 'request_edits') {
    return json({ problem: 'Choose what this review decides.' });
  }
  if (reason.length === 0) return json({ problem: 'Record what you checked before deciding.' });

  const result: ApiResult<ReviewReceiptView> = await reviewProposal(token, proposalId, {
    revision,
    evidenceGeneration,
    evidenceRevision,
    requestKey,
    reason,
    decision,
  });
  if (result.ok) {
    return json({
      notice: `Decision recorded: ${DISPOSITION_LABELS[result.data.state] ?? titleCase(result.data.state)}. Nothing was executed, published or sent.`,
      tone: 'success' as const,
    });
  }
  if (result.status === 401) return json({ state: 'signed_out' as const });
  if (result.status === 409) {
    return json({ notice: `Nothing was recorded. ${result.message}`, tone: 'warning' as const });
  }
  return json({ problem: result.detail ?? result.message });
}

function text(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

function SubmitButton({ children }: { children: ReactNode }) {
  const navigation = useNavigation();
  return (
    <button className="operator-button-primary" type="submit" disabled={navigation.state === 'submitting'}>
      {children}
    </button>
  );
}

export default function CoachProposalRoute() {
  const data = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();

  if (data.state === 'signed_out') return <SignedOutState />;
  if (data.state === 'forbidden') return <AccessDeniedState />;
  if (data.state === 'not_found') {
    return (
      <>
        <div className="operator-page-head">
          <div>
            <h1 className="operator-title">Draft not found</h1>
            <p className="operator-lede">This company has no coaching draft with that id.</p>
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

  const view: ProposalView = data.view;
  const withheld = view.text === null;

  return (
    <>
      <div className="operator-crumbs">
        <Link to="/operator/coach">Coach</Link>
      </div>

      <div className="operator-page-head">
        <div>
          <h1 className="operator-title">{titleCase(view.reasonCode)}</h1>
          <p className="operator-lede">
            {view.patternId}/{view.patternVersion} · revision {view.revision} · evidence generation {view.evidenceGeneration} ·{' '}
            {formatTimestamp(view.window.from)} to {formatTimestamp(view.window.to)}
          </p>
        </div>
        <div className="operator-actions">
          <StatusBadge tone={PROPOSAL_STATE_TONES[view.state] ?? 'neutral'}>
            {PROPOSAL_STATE_LABELS[view.state] ?? titleCase(view.state)}
          </StatusBadge>
        </div>
      </div>

      {actionData !== undefined && 'problem' in actionData ? (
        <Alert tone="danger" title="That decision was not recorded">
          <p>{actionData.problem}</p>
        </Alert>
      ) : null}
      {actionData !== undefined && 'notice' in actionData ? (
        <Alert tone={'tone' in actionData ? actionData.tone : 'success'} title={actionData.notice} />
      ) : null}

      {withheld ? (
        <Alert tone="warning" title="The draft is withheld">
          <p>
            It cites {view.withheldSupportingCases} of {view.withheldSupportingCases + view.supportingCaseIds.length}{' '}
            supporting cases outside your case access. A draft is published whole or not at all, so no wording, evidence
            or review decision is shown here.
          </p>
        </Alert>
      ) : null}

      {view.text === null ? null : (
        <Panel id="coach-draft" title="Draft">
          <dl className="operator-data">
            <div className="operator-data-row">
              <dt>Observed pattern</dt>
              <dd>{view.text.observedPattern}</dd>
            </div>
            <div className="operator-data-row">
              <dt>Baseline</dt>
              <dd>{view.text.baseline}</dd>
            </div>
            <div className="operator-data-row">
              <dt>Recommendation</dt>
              <dd>{view.text.recommendation}</dd>
            </div>
            <div className="operator-data-row">
              <dt>Trial metric</dt>
              <dd>{view.text.trialMetric}</dd>
            </div>
            {view.proposedOwnerActorId === undefined ? null : (
              <div className="operator-data-row">
                <dt>Proposed owner</dt>
                <dd className="operator-code">{view.proposedOwnerActorId}</dd>
              </div>
            )}
            <div className="operator-data-row">
              <dt>Limitations</dt>
              <dd>{view.text.limitations}</dd>
            </div>
          </dl>
          <p className="operator-field-help">
            Accepting records a decision for a separately managed trial. No prompt, policy, operation, outbound message or
            staff record reads this draft.
          </p>
        </Panel>
      )}

      {view.editable && view.text !== null ? (
        <Panel id="coach-proposal-edit" title="Revise the recommendation">
          <Form method="post" className="coach-form">
            <input type="hidden" name="intent" value="revise" />
            <input type="hidden" name="revision" value={view.revision} />
            <input type="hidden" name="evidenceGeneration" value={view.evidenceGeneration} />
            <input type="hidden" name="evidenceRevision" value={view.evidenceRevision} />
            <input type="hidden" name="requestKey" value={data.requestKey} />
            <div className="operator-field">
              <label htmlFor="proposal-recommendation">Recommendation</label>
              <textarea id="proposal-recommendation" name="recommendation" required maxLength={2000} defaultValue={view.text.recommendation} />
            </div>
            <div className="operator-field">
              <label htmlFor="proposal-metric">Trial metric</label>
              <textarea id="proposal-metric" name="trialMetric" required maxLength={2000} defaultValue={view.text.trialMetric} />
            </div>
            <SubmitButton>Submit revision</SubmitButton>
          </Form>
        </Panel>
      ) : null}

      <Panel id="coach-proposal-evidence" title="Supporting cases and evidence">
        <ul className="operator-list">
          {view.supportingCaseIds.map((caseId) => (
            <li key={caseId} className="coach-candidate">
              <Link className="operator-table-link" to={`/operator/coach/cases/${caseId}`}>
                Case
              </Link>{' '}
              <span className="operator-code">{caseId}</span>
            </li>
          ))}
        </ul>
        {view.evidence.length === 0 ? null : (
          <ProofList proof={view.evidence} label="Evidence bound to this revision" />
        )}
      </Panel>

      {view.driver === null ? null : (
        <Panel id="coach-proposal-driver" title="Driver behind this draft">
          <ul className="operator-list">
            <DriverCard driver={view.driver} />
          </ul>
        </Panel>
      )}

      {view.history.length === 0 ? null : (
        <Panel id="coach-proposal-history" title="Review history">
          <ul className="operator-list">
            {view.history.map((review) => (
              <li key={review.reviewId} className="operator-list-item">
                <div className="operator-list-item-head">
                  <h3 className="coach-driver-title">
                    {DISPOSITION_LABELS[review.decision] ?? titleCase(review.decision)}
                  </h3>
                  <span className="operator-field-help">{formatTimestamp(review.decidedAt)}</span>
                </div>
                {review.reason.length === 0 ? null : <p>{review.reason}</p>}
                <p className="operator-field-help">Revision {review.revision}</p>
              </li>
            ))}
          </ul>
        </Panel>
      )}

      {view.reviewable ? (
        <Panel
          id="coach-proposal-review"
          title="Review this revision"
          description="One decision per revision, from a reviewer who did not submit it."
        >
          <Form method="post" className="coach-form">
            <input type="hidden" name="revision" value={view.revision} />
            <input type="hidden" name="evidenceGeneration" value={view.evidenceGeneration} />
            <input type="hidden" name="evidenceRevision" value={view.evidenceRevision ?? ''} />
            <input type="hidden" name="requestKey" value={data.requestKey} />
            <p className="coach-binding">
              Revision {view.revision} · evidence generation {view.evidenceGeneration}
            </p>
            <div className="operator-field">
              <label htmlFor="proposal-decision">Decision</label>
              <select id="proposal-decision" name="decision" defaultValue="request_edits">
                {(['request_edits', 'accept', 'reject'] as const).map((decision) => (
                  <option key={decision} value={decision}>
                    {DISPOSITION_LABELS[decision]}
                  </option>
                ))}
              </select>
            </div>
            <div className="operator-field">
              <label htmlFor="proposal-reason">What you checked</label>
              <textarea id="proposal-reason" name="reason" required maxLength={500} />
            </div>
            <div className="operator-actions">
              <SubmitButton>Record the decision</SubmitButton>
            </div>
          </Form>
        </Panel>
      ) : null}
    </>
  );
}
