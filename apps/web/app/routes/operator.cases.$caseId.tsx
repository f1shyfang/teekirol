import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from '@remix-run/node';
import { json } from '@remix-run/node';
import { Form, Link, useActionData, useLoaderData, useNavigation } from '@remix-run/react';
import type { ReactNode } from 'react';

import type { ApprovalView, CoordinationOperatorView, CoordinationReconciliation } from '../operator/api';
import {
  cancelCoordination,
  claimCase,
  decideApproval,
  loadCase,
  reconcileCoordination,
  reconcileOperation,
  recordManualOutcome,
  releaseCase,
  requestTransfer,
  resumeCoordination,
  type ApiResult,
} from '../operator/api';
import {
  AccessDeniedState,
  Alert,
  DataList,
  EmptyState,
  LoadErrorState,
  Panel,
  SignedOutState,
  StatusBadge,
} from '../operator/components';
import {
  APPROVAL_STATUS_LABELS,
  APPROVAL_STATUS_TONES,
  CASE_STATUS_LABELS,
  CASE_STATUS_TONES,
  CHANNEL_LABELS,
  COORDINATION_CONSENT_LABELS,
  COORDINATION_DELIVERY_LABELS,
  COORDINATION_LABELS,
  COORDINATION_TONES,
  HANDOFF_REASON_LABELS,
  OPERATION_STATUS_LABELS,
  OPERATION_STATUS_TONES,
  POLICY_OUTCOME_LABELS,
  POLICY_OUTCOME_TONES,
  VERIFICATION_STATUS_LABELS,
  formatMinorMoney,
  formatTimestamp,
  parameterLabel,
  parameterValue,
  shortDigest,
  titleCase,
  type Tone,
} from '../operator/format';
import { readOperatorSession } from '../operator/session';

export const meta: MetaFunction = () => [
  { title: 'Case · teekirol operator' },
  { name: 'description', content: 'Operator view of a teekirol concierge case.' },
];

const TRANSFER_REASONS = [
  { value: 'customer_request', label: 'Customer asked for a person' },
  { value: 'cannot_complete', label: 'The concierge cannot complete the request' },
  { value: 'identity_unresolved', label: 'Identity could not be resolved' },
] as const;

export async function loader({ request, params }: LoaderFunctionArgs) {
  const caseId = params.caseId ?? '';
  const token = readOperatorSession(request);
  if (token === null) return json({ state: 'signed_out' as const });

  const result = await loadCase(token, caseId);
  if (result.ok) return json({ state: 'ready' as const, detail: result.data });
  if (result.status === 401) return json({ state: 'signed_out' as const });
  if (result.status === 403) return json({ state: 'forbidden' as const });
  if (result.status === 404) return json({ state: 'not_found' as const });
  return json({
    state: 'error' as const,
    message: 'Couldn’t load this case. Try again.',
    retryHref: `/operator/cases/${encodeURIComponent(caseId)}`,
  });
}

export async function action({ request, params }: ActionFunctionArgs) {
  const token = readOperatorSession(request);
  if (token === null) return json({ state: 'signed_out' as const });

  const caseId = params.caseId ?? '';
  const form = await request.formData();
  const intent = text(form, 'intent');

  switch (intent) {
    case 'claim': {
      const version = readVersion(form);
      if (version === null) return json({ problem: 'Reload the case before taking ownership.' });
      return respond(await claimCase(token, caseId, version), 'You now own this case. Automated writes are paused.');
    }
    case 'release': {
      const version = readVersion(form);
      if (version === null) return json({ problem: 'Reload the case before returning it.' });
      const note = optionalText(form, 'note');
      return respond(
        await releaseCase(token, caseId, version, note),
        'The case is back with automation. Its handoff is completed.',
      );
    }
    case 'approve':
    case 'reject': {
      const approvalId = text(form, 'approvalId');
      const parametersDigest = text(form, 'parametersDigest');
      if (approvalId.length === 0 || parametersDigest.length === 0) {
        return json({ problem: 'Reload the case and try again.' });
      }
      if (intent === 'approve' && form.get('confirmed') !== 'yes') {
        return json({
          problem: 'Confirm that you checked the amount, the destination and the material effects before approving.',
        });
      }
      const note = optionalText(form, 'note');
      return respond(
        await decideApproval(token, caseId, approvalId, {
          decision: intent === 'approve' ? 'approved' : 'rejected',
          parametersDigest,
          ...(note === undefined ? {} : { note }),
        }),
        intent === 'approve'
          ? 'Approval recorded. Nothing is sent to the backend until the execution service releases it.'
          : 'Approval rejected. The action will not be dispatched.',
      );
    }
    case 'reconcile': {
      const operationId = text(form, 'operationId');
      if (operationId.length === 0) return json({ problem: 'Reload the case and try again.' });
      return respond(
        await reconcileOperation(token, caseId, operationId),
        'Status checked against the backend. The latest operation state is shown below.',
      );
    }
    case 'manual-outcome': {
      const operationId = text(form, 'operationId');
      const outcome = text(form, 'outcome');
      const note = text(form, 'note');
      const externalReference = optionalText(form, 'externalReference');
      if (operationId.length === 0 || (outcome !== 'confirmed' && outcome !== 'not_applied')) {
        return json({ problem: 'Choose what the backend record shows.' });
      }
      if (note.length === 0) {
        return json({ problem: 'Record what you checked before closing the operation.' });
      }
      return respond(
        await recordManualOutcome(token, caseId, operationId, {
          outcome,
          note,
          ...(externalReference === undefined ? {} : { externalReference }),
        }),
        'Review recorded. The operation is no longer uncertain.',
      );
    }
    case 'coordination-cancel': {
      const reason = optionalText(form, 'reason');
      return respond(
        await cancelCoordination(token, caseId, reason),
        'The merchant inquiry is cancelled. No further message will be sent; a send that may already have left stays listed until it is reconciled.',
      );
    }
    case 'coordination-reconcile': {
      // The check names one case and reports what its own pass settled. A click that found
      // nothing outstanding says so, and one whose send was settled elsewhere says that
      // instead of claiming the send was resolved here.
      const result = await reconcileCoordination(token, caseId);
      if (!result.ok) return actionFailure(result);
      return json(reconciliationNotice(result.data.reconciliation));
    }
    case 'coordination-resume': {
      // The one act that re-opens held work. The answer is the inquiry as it now stands, so
      // the notice says what the resumed run did rather than assuming it published anything.
      const result = await resumeCoordination(token, caseId);
      if (!result.ok) {
        if (result.status === 401) return json({ state: 'signed_out' as const });
        // A refusal names what still holds the case, which is the part the operator can act
        // on; the generic message alone would leave them without a next step.
        return json({ problem: result.detail ?? result.message });
      }
      return json(resumeNotice(result.data));
    }
    case 'transfer': {
      const reason = text(form, 'reason');
      if (reason.length === 0) return json({ problem: 'Choose why the case is being transferred.' });
      const nextStep = optionalText(form, 'nextStep');
      return respond(
        await requestTransfer(token, caseId, {
          reason,
          ...(nextStep === undefined ? {} : { nextStep }),
        }),
        'Transfer request recorded. The case stays with automation until an operator takes it.',
      );
    }
    default:
      return json({ problem: 'That action is not supported.' });
  }
}

function respond(result: ApiResult<unknown>, notice: string) {
  if (result.ok) return json({ notice });
  return actionFailure(result);
}

/**
 * What the check actually settled, in the operator's words.
 *
 * The settlement count decides what the notice claims: a send another check or the background
 * sweep settled first leaves the count at zero, so the notice says the send was already
 * settled instead of taking the change in the case's own counts as this click's work. A send
 * that stays unresolved is a warning, because the case is still held.
 *
 * The count is the coordinator's, and it is scoped across every run of the case, so the send it
 * settled is not necessarily the one the panel displays. The notice reports the count alone and
 * leaves the separate send field to show its own result.
 */
function reconciliationNotice(reconciliation: CoordinationReconciliation): {
  readonly notice: string;
  readonly tone: Tone;
} {
  if (reconciliation.reconciled > 0) {
    const settled =
      reconciliation.reconciled === 1
        ? 'The transport settled one merchant send.'
        : `The transport settled ${reconciliation.reconciled} merchant sends.`;
    return reconciliation.outstandingAfter === 0
      ? { notice: `${settled} Nothing is outstanding on this case.`, tone: 'success' }
      : {
          notice: `${settled} ${reconciliation.outstandingAfter} still unresolved on this case.`,
          tone: 'warning',
        };
  }
  if (reconciliation.outstandingAfter > 0) {
    return {
      notice: 'The merchant send is still unresolved. It stays listed as pending on this case.',
      tone: 'warning',
    };
  }
  if (reconciliation.outstandingBefore > 0) {
    return {
      notice: 'The merchant send was settled before this check. Nothing is outstanding now.',
      tone: 'success',
    };
  }
  return { notice: 'No merchant send was outstanding, so nothing changed.', tone: 'success' };
}

/**
 * What re-opening the inquiry did, read from the inquiry as it now stands.
 *
 * Re-opening the run is the whole of the act, so the resume publishes nothing itself: the
 * answer it was holding is interpreted by the next maintenance pass or the merchant's next
 * reply. Nothing here predicts which of those lands first, so the notice repeats the state the
 * server returned, with the next step it derived.
 */
function resumeNotice(view: CoordinationOperatorView): { readonly notice: string; readonly tone: Tone } {
  if (view.state === 'answered') {
    return {
      notice:
        'The inquiry resumed and the merchant’s answer is already recorded. The customer chat shows it with its source the next time the request is opened.',
      tone: 'success',
    };
  }
  if (view.state === 'needs_review') {
    return {
      notice: 'The inquiry resumed but still needs a person. Check what the coordinator recorded before acting.',
      tone: 'warning',
    };
  }
  if (view.state === 'cancelled') {
    return {
      notice: 'The inquiry is cancelled, so nothing resumed. The customer can ask a fresh question.',
      tone: 'warning',
    };
  }
  return { notice: `The inquiry resumed. ${view.nextStep}`, tone: 'success' };
}

/** The failure the operator console renders for a refused action. */
function actionFailure(result: Extract<ApiResult<unknown>, { readonly ok: false }>) {
  if (result.status === 401) return json({ state: 'signed_out' as const });
  return json({ problem: result.message });
}

function text(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

function optionalText(form: FormData, name: string): string | undefined {
  const value = text(form, name);
  return value.length === 0 ? undefined : value;
}

function readVersion(form: FormData): number | null {
  const value = Number(text(form, 'expectedClaimVersion'));
  return Number.isInteger(value) && value >= 1 ? value : null;
}

function SubmitButton({
  children,
  variant = 'primary',
  disabled = false,
}: {
  children: ReactNode;
  variant?: 'primary' | 'secondary';
  disabled?: boolean;
}) {
  const navigation = useNavigation();
  const submitting = navigation.state === 'submitting';
  return (
    <button
      className={variant === 'primary' ? 'operator-button-primary' : 'operator-button-secondary'}
      type="submit"
      disabled={disabled || submitting}
    >
      {children}
    </button>
  );
}

export default function CaseDetailRoute() {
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
            <p className="operator-lede">
              This case is not available to your company. It may belong to another company or no longer exist.
            </p>
          </div>
        </div>
        <p>
          <Link className="operator-table-link" to="/operator/cases">
            Back to the case queue
          </Link>
        </p>
      </>
    );
  }
  if (data.state === 'error') {
    return <LoadErrorState message={data.message} retryHref={data.retryHref} />;
  }

  const detail = data.detail;
  const caseView = detail.case;
  const ownership = detail.ownership;

  return (
    <>
      <div className="operator-crumbs">
        <Link to="/operator/cases">Case queue</Link>
      </div>

      <div className="operator-page-head">
        <div>
          <h1 className="operator-title">{caseView.request.summary}</h1>
          <p className="operator-lede">
            {titleCase(caseView.workflow)} · {CHANNEL_LABELS[caseView.primaryChannel] ?? caseView.primaryChannel} ·
            Case <span className="operator-code">{caseView.caseId}</span>
          </p>
        </div>
        <div className="operator-actions">
          <StatusBadge tone={CASE_STATUS_TONES[detail.status]}>{CASE_STATUS_LABELS[detail.status]}</StatusBadge>
          {ownership.isYours ? <StatusBadge tone="info">You own this case</StatusBadge> : null}
          <StatusBadge tone={ownership.automationPaused ? 'warning' : 'neutral'}>
            {ownership.automationPaused ? 'Automation paused' : 'Automation active'}
          </StatusBadge>
        </div>
      </div>

      {actionData !== undefined && 'problem' in actionData ? (
        <Alert tone="danger" title="That action did not go through">
          <p>{actionData.problem}</p>
        </Alert>
      ) : null}
      {actionData !== undefined && 'notice' in actionData ? (
        <Alert
          tone={'tone' in actionData ? actionData.tone : 'success'}
          title={actionData.notice}
        />
      ) : null}

      <Panel id="next-step" title="Next step">
        <p className="operator-next-step">{detail.nextStep}</p>
      </Panel>

      <Panel
        id="coach"
        title="Coach analytics"
        description="The conversation review for this case: its QA result, its driver and its shadow eligibility."
      >
        <p>
          <Link className="operator-table-link" to={`/operator/coach/cases/${caseView.caseId}`}>
            Open the conversation review
          </Link>
          . That view has its own grants, so it can be unavailable to a session that may read this case.
        </p>
      </Panel>

      {detail.coordination !== null ? (
        <Panel
          id="coordination"
          title="Merchant inquiry"
          description={detail.coordination.source}
        >
          <div className="operator-actions">
            <StatusBadge tone={COORDINATION_TONES[detail.coordination.state]}>
              {COORDINATION_LABELS[detail.coordination.state]}
            </StatusBadge>
            {detail.coordination.pendingEffect ? (
              <StatusBadge tone="warning">Message may be in flight</StatusBadge>
            ) : null}
            {detail.coordination.releaseBlockedReason !== null ? (
              <StatusBadge tone="warning">Release blocked</StatusBadge>
            ) : null}
          </div>

          <DataList
            items={[
              { label: 'Merchant', value: detail.coordination.merchantDisplayName ?? 'Not chosen' },
              { label: 'Question', value: detail.coordination.question ?? 'Not recorded' },
              {
                label: 'Customer decision',
                value:
                  detail.coordination.consentStatus === null
                    ? 'None recorded'
                    : COORDINATION_CONSENT_LABELS[detail.coordination.consentStatus] ??
                      titleCase(detail.coordination.consentStatus),
              },
              {
                label: 'Approval expires',
                value:
                  detail.coordination.consentExpiresAt === null
                    ? 'Not applicable'
                    : formatTimestamp(detail.coordination.consentExpiresAt),
              },
              {
                label: 'Send',
                value:
                  detail.coordination.deliveryState === null
                    ? 'No message prepared'
                    : (COORDINATION_DELIVERY_LABELS[detail.coordination.deliveryState] ??
                      titleCase(detail.coordination.deliveryState)),
              },
              {
                label: 'Answer',
                value:
                  detail.coordination.answer === null
                    ? detail.coordination.publication ?? 'No answer recorded'
                    : `${titleCase(detail.coordination.answer)} · ${detail.coordination.evidenceState ?? 'recorded'}`,
              },
              { label: 'What to do', value: detail.coordination.nextStep },
            ]}
          />

          {detail.coordination.pendingEffect ? (
            <Alert tone="warning" title="A merchant message may already have left">
              <p>
                A claim stops new sends but cannot recall this one. Reconcile the send before returning the case to
                automation.
              </p>
            </Alert>
          ) : null}

          <div className="operator-actions">
            {detail.coordination.canReconcile ? (
              <Form method="post">
                <input type="hidden" name="intent" value="coordination-reconcile" />
                <SubmitButton variant="secondary">Check the send</SubmitButton>
              </Form>
            ) : null}
            {detail.coordination.canCancel ? (
              <Form method="post" className="operator-form">
                <input type="hidden" name="intent" value="coordination-cancel" />
                <div className="operator-field">
                  <label htmlFor="coordination-cancel-reason">Why cancel</label>
                  <input id="coordination-cancel-reason" name="reason" maxLength={500} />
                </div>
                <SubmitButton variant="secondary">Cancel the inquiry</SubmitButton>
              </Form>
            ) : null}
          </div>

          {detail.coordination.canResume ? (
            <Form method="post" className="operator-form">
              <input type="hidden" name="intent" value="coordination-resume" />
              <p className="operator-field-help">
                The inquiry is held for review and nothing it sent is still in flight. This control resumes this
                inquiry only: automation can process an answer already received once the case is handed back, and
                otherwise the inquiry waits for the reply again. Returning the case to automation stays a separate
                decision.
              </p>
              <SubmitButton variant="secondary">Resume the inquiry</SubmitButton>
            </Form>
          ) : detail.coordination.state === 'needs_review' && detail.coordination.resumeBlockedReason !== null ? (
            <p className="operator-field-help">{detail.coordination.resumeBlockedReason}</p>
          ) : null}
        </Panel>
      ) : null}

      {detail.uncertainOperations.length > 0 ? (
        <Panel
          id="uncertain-operations"
          title="Uncertain operation"
          description="The backend may already have applied this write. Check its status before anything else; the concierge will not retry it automatically."
        >
          <Alert tone="warning" title="The outcome is unknown, which is not a rejection">
            <p>
              Do not ask the customer to repeat the request. Confirm the backend record first, then continue from the
              result.
            </p>
          </Alert>
          <ul className="operator-list">
            {detail.uncertainOperations.map((operation) => (
              <li className="operator-list-item" key={operation.operationId}>
                <div className="operator-list-item-head">
                  <StatusBadge tone="warning">{OPERATION_STATUS_LABELS[operation.status]}</StatusBadge>
                  <span className="operator-code">{operation.operationKey}</span>
                </div>
                <DataList
                  items={[
                    { label: 'Action', value: titleCase(operation.action) },
                    { label: 'Status detail', value: titleCase(operation.statusDetail) },
                    { label: 'Attempts', value: String(operation.attemptCount) },
                    { label: 'Backend reference', value: operation.externalReference ?? 'None recorded' },
                    { label: 'What to do', value: operation.retryReason },
                  ]}
                />
                <div className="operator-actions">
                  <Form method="post">
                    <input type="hidden" name="intent" value="reconcile" />
                    <input type="hidden" name="operationId" value={operation.operationId} />
                    <SubmitButton disabled={!operation.connector.lookupSupported}>
                      Check status again
                    </SubmitButton>
                  </Form>
                  {!operation.connector.lookupSupported ? (
                    <span className="operator-participant">
                      This provider cannot report a status. Record what you found instead.
                    </span>
                  ) : null}
                </div>
                <details className="operator-details">
                  <summary className="operator-details-summary">Record what the backend shows</summary>
                  <Form method="post" className="operator-details-body operator-form">
                    <input type="hidden" name="intent" value="manual-outcome" />
                    <input type="hidden" name="operationId" value={operation.operationId} />
                    <div className="operator-field">
                      <label htmlFor={`outcome-${operation.operationId}`}>What does the backend record show?</label>
                      <select id={`outcome-${operation.operationId}`} name="outcome" defaultValue="confirmed">
                        <option value="confirmed">The write was applied</option>
                        <option value="not_applied">The write was not applied</option>
                      </select>
                    </div>
                    <div className="operator-field">
                      <label htmlFor={`reference-${operation.operationId}`}>Backend reference</label>
                      <input
                        id={`reference-${operation.operationId}`}
                        name="externalReference"
                        maxLength={200}
                        aria-describedby={`reference-help-${operation.operationId}`}
                      />
                      <p id={`reference-help-${operation.operationId}`} className="operator-field-help">
                        Required when the write was applied.
                      </p>
                    </div>
                    <div className="operator-field">
                      <label htmlFor={`note-${operation.operationId}`}>What you checked</label>
                      <textarea
                        id={`note-${operation.operationId}`}
                        name="note"
                        required
                        maxLength={500}
                      />
                    </div>
                    <SubmitButton variant="secondary">Record review</SubmitButton>
                  </Form>
                </details>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}

      <Panel
        id="ownership"
        title="Ownership and automation"
        description="Taking a case pauses automated writes. Returning it resumes them only after no operation can still change the backend."
      >
        <DataList
          items={[
            {
              label: 'Owner',
              value: ownership.isYours
                ? 'You'
                : ownership.owner.kind === 'operator'
                  ? 'Another operator'
                  : 'Automation',
            },
            { label: 'Claim version', value: <span className="operator-code">{ownership.claimVersion}</span> },
            {
              label: 'Automated writes',
              value: ownership.automationPaused ? 'Paused while an operator owns the case' : 'Active',
            },
            {
              label: 'Already dispatched',
              value:
                ownership.dispatchedOperationIds.length === 0 ? (
                  'None'
                ) : (
                  <ul className="operator-list">
                    {ownership.dispatchedOperationIds.map((operationId) => (
                      <li key={operationId}>
                        <span className="operator-code">{operationId}</span>
                      </li>
                    ))}
                  </ul>
                ),
            },
            {
              label: 'New automated writes',
              value: ownership.automationPaused ? 'Blocked until the case is returned' : 'Allowed',
            },
          ]}
        />

        <div className="operator-actions">
          {detail.capabilities.canClaim ? (
            <Form method="post">
              <input type="hidden" name="intent" value="claim" />
              <input type="hidden" name="expectedClaimVersion" value={ownership.claimVersion} />
              <SubmitButton>Take ownership</SubmitButton>
            </Form>
          ) : null}
        </div>

        {ownership.isYours ? (
          <Form method="post" className="operator-form">
            <input type="hidden" name="intent" value="release" />
            <input type="hidden" name="expectedClaimVersion" value={ownership.claimVersion} />
            <div className="operator-field">
              <label htmlFor="release-note">Release note (optional)</label>
              <textarea id="release-note" name="note" maxLength={500} />
              <p className="operator-field-help">Recorded in the audit trail when you return the case.</p>
            </div>
            <div className="operator-actions">
              <SubmitButton variant="secondary" disabled={!detail.capabilities.canRelease}>
                Return to automation
              </SubmitButton>
            </div>
          </Form>
        ) : null}

        {ownership.isYours && !detail.capabilities.canRelease && ownership.release.detail !== undefined ? (
          <Alert tone="warning" title="The case cannot be returned yet">
            <p>{ownership.release.detail}</p>
          </Alert>
        ) : null}

        <details className="operator-details">
          <summary className="operator-details-summary">Record a customer’s transfer request</summary>
          <Form method="post" className="operator-details-body operator-form">
            <input type="hidden" name="intent" value="transfer" />
            <div className="operator-field">
              <label htmlFor="transfer-reason">Reason</label>
              <select id="transfer-reason" name="reason" defaultValue="customer_request">
                {TRANSFER_REASONS.map((reason) => (
                  <option key={reason.value} value={reason.value}>
                    {reason.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="operator-field">
              <label htmlFor="transfer-next-step">Next step for the operator</label>
              <textarea id="transfer-next-step" name="nextStep" maxLength={500} />
              <p className="operator-field-help">
                Leave blank to use the next step derived from the case records. The case stays with automation until
                an operator takes it.
              </p>
            </div>
            <SubmitButton variant="secondary">Record transfer request</SubmitButton>
          </Form>
        </details>
      </Panel>

      <Panel id="prior-confirmation" title="Prior confirmation">
        {detail.priorConfirmation === null ? (
          <EmptyState title="No confirmation recorded">
            <p>The customer has not confirmed parameters for this case yet.</p>
          </EmptyState>
        ) : (
          <>
            {detail.priorConfirmation.boundToCurrentParameters ? (
              <Alert tone="success" title="The customer confirmed these parameters">
                <p>{formatTimestamp(detail.priorConfirmation.confirmedAt)}</p>
              </Alert>
            ) : (
              <Alert tone="warning" title="The parameters changed after this confirmation">
                <p>
                  This confirmation no longer authorises the action. Nothing is dispatched until the customer confirms
                  the new parameters.
                </p>
              </Alert>
            )}
            <DataList
              items={[
                { label: 'Action', value: titleCase(detail.priorConfirmation.action) },
                { label: 'Confirmed by', value: titleCase(detail.priorConfirmation.confirmedByKind) },
                {
                  label: 'Channel',
                  value:
                    CHANNEL_LABELS[detail.priorConfirmation.channel] ?? detail.priorConfirmation.channel,
                },
                {
                  label: 'Parameters digest',
                  value: (
                    <span className="operator-code" title={detail.priorConfirmation.parametersDigest}>
                      {shortDigest(detail.priorConfirmation.parametersDigest)}
                    </span>
                  ),
                },
              ]}
            />
            <h3 className="operator-panel-title">Effects explained before confirmation</h3>
            <ul>
              {detail.priorConfirmation.materialEffects.map((effect) => (
                <li key={effect}>{effect}</li>
              ))}
            </ul>
            <details className="operator-details">
              <summary className="operator-details-summary">Confirmed parameters</summary>
              <div className="operator-details-body">
                <DataList
                  items={Object.entries(detail.priorConfirmation.parameters).map(([key, value]) => ({
                    label: parameterLabel(key),
                    value: parameterValue(value),
                  }))}
                />
              </div>
            </details>
          </>
        )}
      </Panel>

      <div className="operator-grid operator-grid-two">
        <Panel id="policy" title="Policy decision">
          {detail.policy === null ? (
            <EmptyState title="No policy decision yet">
              <p>A decision is recorded before any action is confirmed.</p>
            </EmptyState>
          ) : (
            <DataList
              items={[
                {
                  label: 'Outcome',
                  value: (
                    <StatusBadge tone={POLICY_OUTCOME_TONES[detail.policy.outcome] ?? 'neutral'}>
                      {POLICY_OUTCOME_LABELS[detail.policy.outcome] ?? detail.policy.outcome}
                    </StatusBadge>
                  ),
                },
                {
                  label: 'Policy',
                  value: `${detail.policy.policyId} version ${detail.policy.policyVersion}`,
                },
                { label: 'Reason', value: `${titleCase(detail.policy.reasonCode)} — ${detail.policy.reasonDetail}` },
                {
                  label: 'Approval requirement',
                  value:
                    detail.policy.approvalRequirement === undefined
                      ? 'None'
                      : `${detail.policy.approvalRequirement.approverRole}${
                          detail.policy.approvalRequirement.threshold === undefined
                            ? ''
                            : ` above ${formatMinorMoney(detail.policy.approvalRequirement.threshold)}`
                        }`,
                },
                ...(detail.policy.conflicts === undefined
                  ? []
                  : [
                      {
                        label: 'Conflicting rules',
                        value: detail.policy.conflicts
                          .map((conflict) => `${conflict.ruleId}: ${conflict.description}`)
                          .join('; '),
                      },
                    ]),
              ]}
            />
          )}
        </Panel>

        <Panel id="verification" title="Identity verification">
          {detail.verification === null ? (
            <EmptyState title="No verification recorded">
              <p>Account details should not be disclosed until verification succeeds.</p>
            </EmptyState>
          ) : (
            <DataList
              items={[
                { label: 'Status', value: VERIFICATION_STATUS_LABELS[detail.verification.status] ?? detail.verification.status },
                { label: 'Level', value: titleCase(detail.verification.level) },
                {
                  label: 'Scope',
                  value: `${titleCase(detail.verification.scope.resourceType)} · ${detail.verification.scope.actions
                    .map(titleCase)
                    .join(', ')}`,
                },
                {
                  label: 'Attempts',
                  value: `${detail.verification.attempts.used} of ${detail.verification.attempts.limit}`,
                },
                {
                  label: 'Expires',
                  value: `${formatTimestamp(detail.verification.expiresAt)}${
                    detail.verification.expiredAtRead ? ' (expired)' : ''
                  }`,
                },
              ]}
            />
          )}
        </Panel>
      </div>

      <Panel
        id="approvals"
        title="Approvals"
        description="An approval authorises exactly the parameters it is bound to. Changing the amount or destination invalidates it."
      >
        {detail.approvals.length === 0 ? (
          <EmptyState title="No approval requested">
            <p>This case does not need an operator approval yet.</p>
          </EmptyState>
        ) : (
          <ul className="operator-list">
            {detail.approvals.map((approval) => (
              <ApprovalItem
                key={approval.approvalId}
                approval={approval}
                canApprove={detail.capabilities.canApprove}
              />
            ))}
          </ul>
        )}
      </Panel>

      <Panel id="operations" title="Operations">
        {detail.operations.length === 0 ? (
          <EmptyState title="No operations yet">
            <p>A write appears here once it is prepared; its attempt history stays with it.</p>
          </EmptyState>
        ) : (
          <div className="operator-table-scroll" role="region" aria-label="Operations for this case" tabIndex={0}>
            <table className="operator-table">
              <thead>
                <tr>
                  <th scope="col">Operation</th>
                  <th scope="col">Status</th>
                  <th scope="col">Detail</th>
                  <th scope="col">Attempts</th>
                  <th scope="col">Reference</th>
                  <th scope="col">Last checked</th>
                </tr>
              </thead>
              <tbody>
                {detail.operations.map((operation) => (
                  <tr key={operation.operationId}>
                    <th scope="row">
                      <span className="operator-code">{operation.operationKey}</span>
                    </th>
                    <td>
                      <StatusBadge tone={OPERATION_STATUS_TONES[operation.status]}>
                        {OPERATION_STATUS_LABELS[operation.status]}
                      </StatusBadge>
                    </td>
                    <td>{titleCase(operation.statusDetail)}</td>
                    <td>{operation.attemptCount}</td>
                    <td>{operation.externalReference ?? 'None'}</td>
                    <td>
                      {operation.lastReconciledAt === undefined
                        ? 'Not checked'
                        : formatTimestamp(operation.lastReconciledAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <div className="operator-grid operator-grid-two">
        <Panel id="handoff" title="Handoff">
          {detail.handoff === null ? (
            <EmptyState title="No handoff recorded">
              <p>A customer request, an approval requirement or an uncertain operation creates one.</p>
            </EmptyState>
          ) : (
            <>
              <DataList
                items={[
                  {
                    label: 'Reason',
                    value: HANDOFF_REASON_LABELS[detail.handoff.reason] ?? titleCase(detail.handoff.reason),
                  },
                  { label: 'Status', value: titleCase(detail.handoff.status) },
                  { label: 'Requested by', value: titleCase(detail.handoff.requestedBy.kind) },
                  { label: 'Requested', value: formatTimestamp(detail.handoff.createdAt) },
                  {
                    label: 'Verification at handoff',
                    value:
                      VERIFICATION_STATUS_LABELS[detail.handoff.summary.verificationStatus] ??
                      titleCase(detail.handoff.summary.verificationStatus),
                  },
                ]}
              />
              <h3 className="operator-panel-title">Summary for the operator</h3>
              <p>{detail.handoff.summary.request}</p>
              <p className="operator-field-help">Next step recorded at handoff: {detail.handoff.summary.nextStep}</p>
            </>
          )}
        </Panel>

        <Panel id="audit" title="Audit trail">
          {detail.auditTrail.length === 0 ? (
            <EmptyState title="No audit records yet">
              <p>Actions on the case append records here.</p>
            </EmptyState>
          ) : (
            <ul className="operator-list">
              {detail.auditTrail.map((event) => (
                <li className="operator-list-item" key={event.eventId}>
                  <div className="operator-list-item-head">
                    <strong>{titleCase(event.kind)}</strong>
                    <time dateTime={event.occurredAt}>{formatTimestamp(event.occurredAt)}</time>
                  </div>
                  {event.actorId === undefined ? null : (
                    <p className="operator-participant">
                      Actor <span className="operator-code">{event.actorId}</span>
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </>
  );
}

function ApprovalItem({ approval, canApprove }: { approval: ApprovalView; canApprove: boolean }) {
  const noteId = `approval-note-${approval.approvalId}`;
  return (
    <li className="operator-list-item">
      <div className="operator-list-item-head">
        <StatusBadge tone={APPROVAL_STATUS_TONES[approval.status]}>
          {APPROVAL_STATUS_LABELS[approval.status]}
        </StatusBadge>
        <span className="operator-participant">{approval.requirement.approverRole}</span>
      </div>
      <DataList
        items={[
          {
            label: 'Threshold',
            value:
              approval.requirement.threshold === undefined
                ? 'No threshold recorded'
                : formatMinorMoney(approval.requirement.threshold),
          },
          { label: 'Requested', value: formatTimestamp(approval.requestedAt) },
          { label: 'Requested by', value: titleCase(approval.requestedByKind) },
          {
            label: 'Bound to',
            value: (
              <span className="operator-code" title={approval.parametersDigest}>
                {shortDigest(approval.parametersDigest)}
              </span>
            ),
          },
          ...(approval.decidedAt === undefined
            ? []
            : [
                {
                  label: 'Decided',
                  value: `${formatTimestamp(approval.decidedAt)} by ${approval.decidedBy?.role ?? 'operator'}`,
                },
              ]),
          ...(approval.note === undefined ? [] : [{ label: 'Note', value: approval.note }]),
        ]}
      />

      {approval.status !== 'pending' ? null : approval.boundToCurrentProposal ? (
        canApprove ? (
          <>
            <Form method="post" className="operator-form">
              <input type="hidden" name="intent" value="approve" />
              <input type="hidden" name="approvalId" value={approval.approvalId} />
              <input type="hidden" name="parametersDigest" value={approval.parametersDigest} />
              <div className="operator-field">
                <label htmlFor={noteId}>Decision note</label>
                <textarea id={noteId} name="note" maxLength={500} />
              </div>
              <label className="operator-check" htmlFor={`${noteId}-confirm`}>
                <input id={`${noteId}-confirm`} name="confirmed" type="checkbox" value="yes" required />
                I checked the amount, the destination and the material effects listed above.
              </label>
              <div className="operator-actions">
                <SubmitButton>Approve</SubmitButton>
              </div>
            </Form>
            <Form method="post" className="operator-actions">
              <input type="hidden" name="intent" value="reject" />
              <input type="hidden" name="approvalId" value={approval.approvalId} />
              <input type="hidden" name="parametersDigest" value={approval.parametersDigest} />
              <SubmitButton variant="secondary">Reject</SubmitButton>
            </Form>
          </>
        ) : (
          <p className="operator-field-help">You do not have approval permission for this case.</p>
        )
      ) : (
        <Alert tone="warning" title="This approval no longer matches the current parameters">
          <p>A new approval request is needed before anything can be dispatched.</p>
        </Alert>
      )}
    </li>
  );
}
