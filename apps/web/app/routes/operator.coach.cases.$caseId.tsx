import { randomUUID } from 'node:crypto';

import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from '@remix-run/node';
import { json } from '@remix-run/node';
import { Form, Link, useActionData, useLoaderData, useNavigation } from '@remix-run/react';
import type { ReactNode } from 'react';

import type { ApiResult } from '../operator/api';
import type { ReviewReceiptView, SubjectView } from '../operator/analytics-api';
import { disposeHold, loadSubject, overrideTopic, reviewAssessment } from '../operator/analytics-api';
import {
  AssessmentPanel,
  CaseShadowPanel,
  StatusLegend,
  SubjectMetaPanel,
  TopicPanel,
  VersionsPanel,
} from '../operator/analytics-components';
import {
  DISPOSITION_LABELS,
  HOLD_STATE_LABELS,
  HOLD_STATE_TONES,
} from '../operator/analytics-format';
import { AccessDeniedState, Alert, EmptyState, LoadErrorState, Panel, SignedOutState, StatusBadge } from '../operator/components';
import { formatTimestamp, titleCase } from '../operator/format';
import { readOperatorSession } from '../operator/session';

export const meta: MetaFunction = () => [
  { title: 'Coach case · teekirol' },
  { name: 'description', content: 'Coach analytics for one conversation.' },
];

/**
 * One case's Coach analytics, with the review commands it permits.
 *
 * The loader issues the request key every form carries, so a double submit is the same
 * request and returns the recorded decision instead of a second one. Each form also carries
 * the exact revision and evidence generation it was rendered from: if either has moved, the
 * API refuses the decision and this page says nothing was recorded.
 */
export async function loader({ request, params }: LoaderFunctionArgs) {
  const caseId = params.caseId ?? '';
  const token = readOperatorSession(request);
  if (token === null) return json({ state: 'signed_out' as const });

  const result = await loadSubject(token, caseId);
  if (result.ok) return json({ state: 'ready' as const, view: result.data, requestKey: `coach-${randomUUID()}` }, { headers: { 'Cache-Control': 'no-store' } });
  if (result.status === 401) return json({ state: 'signed_out' as const });
  if (result.status === 403) return json({ state: 'forbidden' as const });
  if (result.status === 404) return json({ state: 'not_found' as const });
  return json({
    state: 'error' as const,
    message: 'Couldn’t load this case’s analytics. Try again.',
    retryHref: `/operator/coach/cases/${encodeURIComponent(caseId)}`,
  });
}

export const headers = () => ({ 'Cache-Control': 'no-store' });

export async function action({ request, params }: ActionFunctionArgs) {
  const token = readOperatorSession(request);
  if (token === null) return json({ state: 'signed_out' as const });

  const caseId = params.caseId ?? '';
  const form = await request.formData();
  const intent = text(form, 'intent');
  const binding = {
    revision: readInteger(form, 'revision', ['assessment-review', 'assessment-correction', 'assessment-regrade', 'hold-disposition'].includes(intent) ? 0 : 1),
    evidenceGeneration: readInteger(form, 'evidenceGeneration'),
    requestKey: text(form, 'requestKey'),
    reason: text(form, 'reason'),
  };
  if (binding.revision === null || binding.evidenceGeneration === null) {
    return json({ problem: 'Reload the case: the revision this form was built from is missing.' });
  }
  if (binding.requestKey.length === 0) {
    return json({ problem: 'Reload the case: the request key this form was built with is missing.' });
  }
  if (binding.reason.length === 0) {
    return json({ problem: 'Record what you checked before deciding.' });
  }

  switch (intent) {
    case 'assessment-review': {
      const disposition = text(form, 'disposition');
      if (disposition !== 'affirmed' && disposition !== 'insufficient_evidence' && disposition !== 'disputed') {
        return json({ problem: 'Choose what this review decides.' });
      }
      return respond(
        await reviewAssessment(token, caseId, {
          assessmentId: text(form, 'assessmentId'),
          revision: binding.revision,
          evidenceGeneration: binding.evidenceGeneration,
          requestKey: binding.requestKey,
          reason: binding.reason,
          disposition,
        }),
        'Review recorded against this assessment revision.',
      );
    }
    case 'assessment-correction': {
      const choice = text(form, 'correctionEvidence');
      const [messageId, sourceVersion, extra] = choice.split('|');
      if (!messageId || !sourceVersion || extra !== undefined) {
        return json({ problem: 'Choose the reply that reverses the deadline.' });
      }
      const result = await reviewAssessment(token, caseId, {
        ...binding,
        revision: binding.revision,
        evidenceGeneration: binding.evidenceGeneration,
        assessmentId: text(form, 'assessmentId'),
        disposition: 'corrected',
        correction: { kind: 'customer_deadline_reversed', messageId, sourceVersion },
      });
      return respond(result, 'QA correction queued.', { choice, reason: binding.reason });
    }
    case 'assessment-regrade': {
      const id = text(form, 'rubricId');
      const version = text(form, 'rubricVersion');
      if (id.length === 0 || version.length === 0) return json({ problem: 'Name the published rubric and version.' });
      return respond(await reviewAssessment(token, caseId, {
        ...binding,
        revision: binding.revision,
        evidenceGeneration: binding.evidenceGeneration,
        assessmentId: text(form, 'assessmentId'),
        disposition: 'regrade_requested',
        targetRubric: { id, version },
      }), 'Versioned regrade queued.');
    }
    case 'topic-override': {
      const state = text(form, 'state');
      if (state !== 'assigned' && state !== 'unknown' && state !== 'ambiguous' && state !== 'insufficient') {
        return json({ problem: 'Choose the topic result you are recording.' });
      }
      const topicId = optionalText(form, 'topicId');
      if (state === 'assigned' && topicId === undefined) {
        return json({ problem: 'Name the topic you are assigning.' });
      }
      return respond(
        await overrideTopic(token, caseId, {
          revision: binding.revision,
          evidenceGeneration: binding.evidenceGeneration,
          requestKey: binding.requestKey,
          reason: binding.reason,
          state,
          ...(topicId === undefined ? {} : { topicId }),
        }),
        'Driver override recorded. The prior assignment is kept beside it.',
      );
    }
    case 'hold-disposition': {
      const holdId = text(form, 'holdId');
      const disposition = text(form, 'disposition');
      if (holdId.length === 0) return json({ problem: 'Reload the case and pick the hold again.' });
      if (
        disposition !== 'clear_harmless' &&
        disposition !== 'clear_corroborated' &&
        disposition !== 'exclude_transfer_request' &&
        disposition !== 'exclude_wrong_effect' &&
        disposition !== 'remain_disputed'
      ) {
        return json({ problem: 'Choose how this hold is decided.' });
      }
      return respond(
        await disposeHold(token, caseId, holdId, {
          revision: binding.revision,
          evidenceGeneration: binding.evidenceGeneration,
          requestKey: binding.requestKey,
          reason: binding.reason,
          disposition,
        }),
        'Hold decision recorded against this evidence generation.',
      );
    }
    default:
      return json({ problem: 'That action is not supported here.' });
  }
}

/**
 * A committed decision is a notice; a refused one says that nothing was recorded.
 *
 * A conflict or a stale revision is a warning rather than an error, because the page is
 * still usable: reloading it shows the revision that is now current.
 */
function respond(
  result: ApiResult<ReviewReceiptView>,
  notice: string,
  correctionDraft?: { choice: string; reason: string },
) {
  if (result.ok) return json({ notice, tone: 'success' as const });
  if (result.status === 401) return json({ state: 'signed_out' as const });
  if (result.status === 409) {
    return json({ notice: `Nothing was recorded. ${result.message}`, tone: 'warning' as const, correctionDraft });
  }
  return json({ problem: result.detail ?? result.message, correctionDraft });
}

function text(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

function optionalText(form: FormData, name: string): string | undefined {
  const value = text(form, name);
  return value.length === 0 ? undefined : value;
}

function readInteger(form: FormData, name: string, minimum = 1): number | null {
  const raw = text(form, name);
  const value = Number(raw);
  return raw.length > 0 && Number.isSafeInteger(value) && value >= minimum ? value : null;
}

function SubmitButton({ children, disabled = false }: { children: ReactNode; disabled?: boolean }) {
  const navigation = useNavigation();
  return (
    <button
      className="operator-button-primary"
      type="submit"
      disabled={disabled || navigation.state === 'submitting'}
    >
      {children}
    </button>
  );
}

/** The revision, generation and key every decision is bound to, shown so it can be checked. */
function BindingFields({
  revision,
  evidenceGeneration,
  requestKey,
  children,
}: {
  revision: number;
  evidenceGeneration: number;
  requestKey: string;
  children?: ReactNode;
}) {
  return (
    <>
      <input type="hidden" name="revision" value={revision} />
      <input type="hidden" name="evidenceGeneration" value={evidenceGeneration} />
      <input type="hidden" name="requestKey" value={requestKey} />
      {children}
    </>
  );
}

export default function CoachCaseRoute() {
  const data = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();

  if (data.state === 'signed_out') return <SignedOutState />;
  if (data.state === 'forbidden') return <AccessDeniedState />;
  if (data.state === 'not_found') {
    return (
      <>
        <div className="operator-page-head">
          <div>
            <h1 className="operator-title">Case not found</h1>
            <p className="operator-lede">This company has no case with that id.</p>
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
  const requestKey = data.requestKey;
  const openHolds = subject.holds.filter((hold) => hold.state === 'open');
  const latestReview = subject.reviews[0];
  const canCorrect = subject.capabilities.canReviewAssessment && !subject.stale &&
    subject.assessment !== null && latestReview?.disposition === 'disputed' &&
    latestReview.revision === subject.assessment.reviewRevision &&
    latestReview.evidenceGeneration === subject.evidenceGeneration;
  const correctionEvidence = canCorrect
    ? subject.assessment?.findings.find((finding) =>
        finding.criterionId === 'next_step_clarity' && finding.state === 'scored' && finding.score === 2)
        ?.evidence.filter((proof) => proof.source === 'case_message' && proof.messageId === proof.sourceId &&
          proof.structured?.direction === 'outbound' && proof.structured?.claimKind === 'next_step') ?? []
    : [];
  const correctionDraft = actionData && 'correctionDraft' in actionData ? actionData.correctionDraft : undefined;

  return (
    <>
      <div className="operator-crumbs">
        <Link to="/operator/coach">Coach</Link> · <Link to="/operator/cases">Case queue</Link>
      </div>

      <div className="operator-page-head">
        <div>
          <h1 className="operator-title">Conversation review</h1>
          <p className="operator-lede">
            {subject.subject.kind === 'case' ? (
              <>
                Case <span className="operator-code">{subject.subject.caseId}</span> ·{' '}
                <Link className="operator-table-link" to={`/operator/cases/${subject.subject.caseId}`}>
                  Open the case
                </Link>
              </>
            ) : (
              <>
                Unclaimed message <span className="operator-code">{subject.subject.messageId}</span>
              </>
            )}
          </p>
        </div>
        <div className="operator-actions">
          <StatusBadge tone={subject.stale ? 'warning' : 'success'}>
            {subject.stale ? 'Evidence has changed' : 'Current evidence'}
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

      <SubjectMetaPanel subject={subject} />

      <AssessmentPanel subject={subject} />
      {subject.assessment !== null && subject.capabilities.canRegradeAssessment ? (
        <Panel id="coach-assessment-regrade" title="Request a versioned regrade">
          <Form method="post" className="coach-form">
            <BindingFields revision={subject.assessment.reviewRevision} evidenceGeneration={subject.evidenceGeneration} requestKey={requestKey + '-regrade'}>
              <input type="hidden" name="intent" value="assessment-regrade" />
              <input type="hidden" name="assessmentId" value={subject.assessment.assessmentId} />
            </BindingFields>
            <div className="operator-field">
              <label htmlFor="regrade-rubric">Published rubric ID</label>
              <input id="regrade-rubric" name="rubricId" defaultValue={subject.assessment.rubric.id} maxLength={64} required />
            </div>
            <div className="operator-field">
              <label htmlFor="regrade-version">Published version</label>
              <input id="regrade-version" name="rubricVersion" maxLength={20} required />
            </div>
            <div className="operator-field">
              <label htmlFor="regrade-reason">Reason for the regrade</label>
              <textarea id="regrade-reason" name="reason" maxLength={500} required />
            </div>
            <SubmitButton>Queue regrade</SubmitButton>
          </Form>
        </Panel>
      ) : null}
      {subject.assessment === null || (!subject.capabilities.canReviewAssessment && !subject.capabilities.canDisputeAssessment) ? null : (
        <Panel
          id="coach-assessment-review"
          title="Record a QA review"
          description="Record a dispute or decide it after checking the cited evidence."
        >
          <Form method="post" className="coach-form">
            <BindingFields revision={subject.assessment.reviewRevision} evidenceGeneration={subject.evidenceGeneration} requestKey={requestKey}>
              <input type="hidden" name="assessmentId" value={subject.assessment.assessmentId} />
              <input type="hidden" name="intent" value="assessment-review" />
            </BindingFields>
            <p className="coach-binding">
              Revision {subject.assessment.revision} · evidence generation {subject.evidenceGeneration} ·{' '}
              {titleCase(subject.assessment.state)}
            </p>
            <div className="operator-field">
              <label htmlFor="assessment-disposition">Decision</label>
              <select id="assessment-disposition" name="disposition" defaultValue={subject.capabilities.canReviewAssessment ? 'affirmed' : 'disputed'}>
                {(subject.capabilities.canReviewAssessment ? ['affirmed', 'insufficient_evidence'] : []).map((disposition) => (
                  <option key={disposition} value={disposition}>
                    {DISPOSITION_LABELS[disposition]}
                  </option>
                ))}
                {subject.capabilities.canDisputeAssessment ? <option value="disputed">Open a dispute</option> : null}
              </select>
            </div>
            <div className="operator-field">
              <label htmlFor="assessment-reason">What you checked</label>
              <textarea
                id="assessment-reason"
                name="reason"
                required
                maxLength={500}
                aria-describedby="assessment-reason-help"
              />
              <p id="assessment-reason-help" className="operator-field-help">
                The assessment’s own citations are bound to the decision; you cannot attach different evidence.
              </p>
            </div>
            <div className="operator-actions">
              <SubmitButton>Record the review</SubmitButton>
            </div>
          </Form>
        </Panel>
      )}

      {subject.assessment !== null && correctionEvidence.length > 0 ? (
        <Panel
          id="coach-assessment-correction"
          title="Correct the reply deadline finding"
          description="Choose the reply that tells the customer to respond after the deadline recorded when it was sent."
        >
          <Form method="post" className="coach-form">
            <BindingFields revision={subject.assessment.reviewRevision} evidenceGeneration={subject.evidenceGeneration} requestKey={`${requestKey}-correction`}>
              <input type="hidden" name="assessmentId" value={subject.assessment.assessmentId} />
              <input type="hidden" name="intent" value="assessment-correction" />
            </BindingFields>
            <div className="operator-field">
              <label htmlFor="assessment-correction-evidence">Retained reply</label>
              <select id="assessment-correction-evidence" name="correctionEvidence" defaultValue={correctionDraft?.choice ?? ''} required>
                <option value="" disabled>Choose a reply</option>
                {correctionEvidence.map((proof) => (
                  <option key={`${proof.sourceId}|${proof.sourceVersion}`} value={`${proof.sourceId}|${proof.sourceVersion}`}>
                    {formatTimestamp(proof.sourceVersion)} · {proof.sourceId.slice(0, 8)}
                  </option>
                ))}
              </select>
            </div>
            <div className="operator-field">
              <label htmlFor="assessment-correction-reason">What you checked</label>
              <textarea id="assessment-correction-reason" name="reason" maxLength={500} required defaultValue={correctionDraft?.reason} />
            </div>
            <SubmitButton>Queue correction</SubmitButton>
          </Form>
        </Panel>
      ) : null}

      <TopicPanel subject={subject} />
      {subject.overrides.length === 0 ? null : (
        <Panel id="coach-topic-history" title="Topic override history">
          <ul className="operator-list">
            {subject.overrides.map((override) => (
              <li key={override.overrideId} className="operator-list-item">
                <div className="operator-list-item-head">
                  <h3 className="coach-driver-title">{override.topicId ?? titleCase(override.state)}</h3>
                  <StatusBadge tone={override.effective ? 'success' : 'neutral'}>
                    {override.effective ? 'Current' : 'Historical'}
                  </StatusBadge>
                </div>
                <p>{override.reason}</p>
                <p className="operator-field-help">{formatTimestamp(override.createdAt)}</p>
              </li>
            ))}
          </ul>
        </Panel>
      )}
      {subject.assignment === null || !subject.capabilities.canOverrideTopic ? null : (
        <Panel
          id="coach-topic-override"
          title="Override the driver"
          description="An override names the topic result and a reason, and keeps the prior assignment."
        >
          <Form method="post" className="coach-form">
            <BindingFields revision={subject.assignment.revision} evidenceGeneration={subject.evidenceGeneration} requestKey={requestKey}>
              <input type="hidden" name="intent" value="topic-override" />
            </BindingFields>
            <p className="coach-binding">Assignment revision {subject.assignment.revision}</p>
            <div className="operator-field">
              <label htmlFor="override-state">Result</label>
              <select id="override-state" name="state" defaultValue="assigned">
                {(['assigned', 'unknown', 'ambiguous', 'insufficient'] as const).map((state) => (
                  <option key={state} value={state}>
                    {titleCase(state)}
                  </option>
                ))}
              </select>
            </div>
            <div className="operator-field">
              <label htmlFor="override-topic">Topic</label>
              <input
                id="override-topic"
                name="topicId"
                maxLength={64}
                placeholder="fee-question"
                aria-describedby="override-topic-help"
              />
              <p id="override-topic-help" className="operator-field-help">
                Required when the result is “assigned”, and left empty otherwise.
              </p>
            </div>
            <div className="operator-field">
              <label htmlFor="override-reason">What you checked</label>
              <textarea id="override-reason" name="reason" required maxLength={500} />
            </div>
            <div className="operator-actions">
              <SubmitButton>Record the override</SubmitButton>
            </div>
          </Form>
        </Panel>
      )}

      <Panel
        id="coach-holds"
        title="Post-resolution holds"
        description="A customer turn that arrived after resolution holds eligibility until it is decided on evidence."
      >
        {subject.holds.length === 0 ? (
          <EmptyState title="No hold on this ticket">
            <p>A message that arrives after resolution opens one, in the same commit that links it to the case.</p>
          </EmptyState>
        ) : (
          <ul className="operator-list">
            {subject.holds.map((hold) => (
              <li key={hold.holdId} className="operator-list-item">
                <div className="operator-list-item-head">
                  <h3 className="coach-driver-title">
                    Message <span className="operator-code">{hold.messageId}</span>
                  </h3>
                  <StatusBadge tone={HOLD_STATE_TONES[hold.state]}>{HOLD_STATE_LABELS[hold.state]}</StatusBadge>
                </div>
                <p className="operator-field-help">
                  Opened {formatTimestamp(hold.openedAt)} · disposition revision {hold.dispositionRevision} · delivery{' '}
                  {hold.deliveryAuthenticated ? 'authenticated' : 'unconfirmed'}
                  {hold.dispositionedAt === undefined ? '' : ` · decided ${formatTimestamp(hold.dispositionedAt)}`}
                </p>
                {hold.state !== 'open' || !subject.capabilities.canDisposeHold ? null : (
                  <Form method="post" className="coach-form">
                    <BindingFields
                      revision={hold.dispositionRevision + 1}
                      evidenceGeneration={subject.evidenceGeneration}
                      requestKey={requestKey}
                    >
                      <input type="hidden" name="intent" value="hold-disposition" />
                      <input type="hidden" name="holdId" value={hold.holdId} />
                    </BindingFields>
                    <div className="operator-field">
                      <label htmlFor={`hold-disposition-${hold.holdId}`}>Decision</label>
                      <select id={`hold-disposition-${hold.holdId}`} name="disposition" defaultValue="clear_corroborated">
                        {(
                          [
                            'clear_harmless',
                            'clear_corroborated',
                            'exclude_transfer_request',
                            'exclude_wrong_effect',
                            'remain_disputed',
                          ] as const
                        ).map((kind) => (
                          <option key={kind} value={kind}>
                            {DISPOSITION_LABELS[kind]}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="operator-field">
                      <label htmlFor={`hold-reason-${hold.holdId}`}>What you checked</label>
                      <textarea
                        id={`hold-reason-${hold.holdId}`}
                        name="reason"
                        required
                        maxLength={500}
                        aria-describedby={`hold-reason-help-${hold.holdId}`}
                      />
                      <p id={`hold-reason-help-${hold.holdId}`} className="operator-field-help">
                        Only independently established facts clear a hold. A reviewer cannot waive an exclusion.
                      </p>
                    </div>
                    <div className="operator-actions">
                      <SubmitButton>Record the hold decision</SubmitButton>
                    </div>
                  </Form>
                )}
              </li>
            ))}
          </ul>
        )}
        {openHolds.length > 0 ? (
          <p className="operator-field-help">
            {openHolds.length} open {openHolds.length === 1 ? 'hold suppresses' : 'holds suppress'} any shadow unit for this
            ticket until decided.
          </p>
        ) : null}
      </Panel>

      {subject.entitlement === null && subject.ledger.length === 0 ? null : <CaseShadowPanel subject={subject} />}

      {subject.reviews.length === 0 ? null : (
        <Panel id="coach-reviews" title="Review history">
          <ul className="operator-list">
            {subject.reviews.map((review) => (
              <li key={review.reviewId} className="operator-list-item">
                <div className="operator-list-item-head">
                  <h3 className="coach-driver-title">{DISPOSITION_LABELS[review.disposition] ?? titleCase(review.disposition)}</h3>
                  <span className="operator-field-help">{formatTimestamp(review.decidedAt)}</span>
                </div>
                <p>{review.reason}</p>
                <p className="operator-field-help">
                  Revision {review.revision} · evidence generation {review.evidenceGeneration}
                </p>
                {review.publication === undefined ? null : (
                  <p className="operator-field-help">
                    {review.publication.state === 'published' ? 'Replacement published'
                      : review.publication.state === 'queued' ? 'Replacement queued'
                        : review.publication.state === 'exhausted' ? 'Replacement needs a redrive' : 'Replacement authorization is stale'}
                  </p>
                )}
                {review.evidenceGeneration !== subject.evidenceGeneration ? (
                  <p className="operator-field-help">The case evidence has changed since this review.</p>
                ) : null}
              </li>
            ))}
          </ul>
        </Panel>
      )}

      <StatusLegend />
      <VersionsPanel versions={subject.versions} asOf={subject.asOf} />
    </>
  );
}
