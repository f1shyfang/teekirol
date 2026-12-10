import type { ReactNode } from 'react';

import type { ActionFunctionArgs, HeadersFunction, LinksFunction, LoaderFunctionArgs, MetaFunction } from '@remix-run/node';
import { Form, Link, useActionData, useLoaderData, useNavigation } from '@remix-run/react';
import type { CoordinationProposalView, CoordinationStatusView } from '@teekirol/integrations';

import {
  ACTION_LABELS,
  ACTION_STATE_LABELS,
  CHANNEL_LABELS,
  COORDINATION_STATE_LABELS,
  RESOLUTION_TONES,
  VERIFICATION_STATUS_LABELS,
  actionStateTone,
  coordinationTone,
  formatTimestamp,
  operationDetailLabel,
  type Tone,
} from '../lib/web-chat/format';
import { resolveChatPage } from '../lib/web-chat/page';
import type { ChatFieldErrors, ChatNotice, ChatRouteData } from '../lib/web-chat/route.server';
import { chatAction, chatLoader } from '../lib/web-chat/route.server';

import chatStylesUrl from '../lib/web-chat/chat.css?url';

export const meta: MetaFunction = () => [
  { title: 'Talk to us · teekirol' },
  {
    name: 'description',
    content: 'Ask about a booking, a refund or a card. Every change shows its details and any fee before you confirm it.',
  },
];

export const links: LinksFunction = () => [{ rel: 'stylesheet', href: chatStylesUrl }];

export const headers: HeadersFunction = () => ({ 'Cache-Control': 'no-store' });
export const loader = (args: LoaderFunctionArgs) => chatLoader(args);
export const action = (args: ActionFunctionArgs) => chatAction(args);

/**
 * The customer chat route.
 *
 * The screen has two jobs: keep the conversation readable, and show one request at a time
 * with the exact details, the fee, the current verification scope and the state of the
 * booking-system operation. The conversation comes from the loader; the outcome of the
 * customer's last submission — a field error, the text they typed, a refusal — comes from
 * the action, and `resolveChatPage` merges the two. The loader and action in
 * `app/lib/web-chat/route.server.ts` own the session and the API calls.
 */
export default function ConciergeChat() {
  const loaded = useLoaderData() as ChatRouteData;
  const submitted = useActionData() as ChatRouteData | undefined;
  const data = resolveChatPage(loaded, submitted ?? null);
  const navigation = useNavigation();
  const busy = navigation.state !== 'idle';
  const startingChat = busy && navigation.formData?.get('intent') === 'start-new-chat';
  const { view, lockedCase } = data;
  const retryVerification = data.retryVerification;
  const finished = view?.status === 'resolved' || view?.status === 'closed';

  return (
    <>
      <header className="app-header">
        <div className="app-frame">
          <Link className="wordmark" to="/">
            teekirol
          </Link>
        </div>
      </header>
      <main className="app-frame chat">
        <div className="chat-intro">
          <h1>Talk to us</h1>
          <p className="chat-lede">
            Ask about a booking, a refund or a card. Anything that changes your account is shown here in full,
            with any fee, before you confirm it.
          </p>
        </div>

        {data.loadError ? (
          <Alert tone="error" title="Conversation unavailable" message={data.loadError}>
            <Link className="chat-button-secondary" to="/concierge/chat">
              Try again
            </Link>
          </Alert>
        ) : null}

        {data.notice ? <Notice notice={data.notice} /> : null}
        {data.retryMessage ? (
          <Alert
            tone="warning"
            title="Message delivery unconfirmed"
            message="We could not confirm your last message. It may already be with us. Try again and we will resume it from the copy we saved."
          >
            <Form method="post" replace>
              <input type="hidden" name="intent" value="retry" />
              <input type="hidden" name="clientMessageId" value={data.retryMessage.clientMessageId} />
              <p className="chat-help" id="retry-text-help">
                We do not repeat your message back here, and you do not need to type it again.
              </p>
              <button className="chat-button-secondary" type="submit" disabled={busy} aria-describedby="retry-text-help">
                Try again
              </button>
            </Form>
          </Alert>
        ) : null}

        <div className="chat-layout">
          <section className="chat-panel chat-panel-transcript" aria-labelledby="conversation-heading">
            <h2 id="conversation-heading">Conversation</h2>
            {data.transcript.length === 0 ? (
              <p className="chat-empty">
                {lockedCase
                  ? 'Confirm it is you to see your conversation.'
                  : 'No messages yet. Tell us what you need and we will check it.'}
              </p>
            ) : (
              <ol className="chat-messages">
                {data.transcript.map((message) => (
                  <li key={message.messageId} className={`chat-message chat-message-${message.role}`}>
                    <div className="chat-message-meta">
                      <span className="chat-message-role">
                        {message.role === 'customer' ? 'You' : 'Concierge'}
                      </span>
                      <span className="chat-message-channel">{CHANNEL_LABELS[message.channel]}</span>
                      <time dateTime={message.at}>{formatTimestamp(message.at)}</time>
                    </div>
                    <p className="chat-message-text">{message.text}</p>
                    {message.resolution ? (
                      <Status tone={RESOLUTION_TONES[message.resolution.kind]} label={message.resolution.label} />
                    ) : null}
                  </li>
                ))}
              </ol>
            )}

            {!finished ? (
              <Form method="post" className="chat-composer" replace>
                <input type="hidden" name="intent" value="send" />
                <input type="hidden" name="clientMessageId" value={data.clientMessageId} />
                <div className="chat-field">
                  <label htmlFor="chat-message">Your message</label>
                  <textarea
                    id="chat-message"
                    name="text"
                    rows={3}
                    defaultValue={data.text}
                    aria-invalid={data.errors.text ? true : undefined}
                    aria-describedby={data.errors.text ? 'chat-message-error' : undefined}
                    required
                  />
                  {data.errors.text ? (
                    <p className="chat-field-error" id="chat-message-error">
                      {data.errors.text}
                    </p>
                  ) : null}
                </div>
                <button type="submit" className="chat-button-primary" disabled={busy || !data.sessionFingerprint}>
                  {busy ? 'Sending…' : 'Send message'}
                </button>
              </Form>
            ) : null}
            {data.sessionFingerprint && (finished || lockedCase) ? (
              <Form method="post" className="chat-composer" replace>
                <input type="hidden" name="intent" value="start-new-chat" />
                <p className="chat-hint" id="new-chat-hint">Starting a new chat replaces the conversation shown here.</p>
                <button type="submit" className="chat-button-secondary" disabled={busy} aria-describedby="new-chat-hint">
                  {startingChat ? 'Starting…' : 'Start a new chat'}
                </button>
              </Form>
            ) : null}
          </section>

          <aside className="chat-panel chat-panel-case" aria-labelledby="request-heading">
            <h2 id="request-heading">Your request</h2>

            {retryVerification ? (
              // A verification whose outcome the browser never learned keeps its own form with the
              // scope and the opaque reference it was submitted with, so a retry resumes that
              // submission instead of starting a new one. The proof field stays blank: the code is
              // never repeated back, and the refreshed view cannot stand in for this form even when
              // it already reports the check as verified or the service as unavailable.
              <VerificationForm
                caseId={retryVerification.caseId}
                action={retryVerification.action}
                description={
                  retryVerification.requestNewCode
                    ? `We could not send a new code for ${ACTION_LABELS[retryVerification.action]} just now. Try again and we will resume the same request.`
                    : `We could not confirm the code for ${ACTION_LABELS[retryVerification.action]} just now. Enter it again and we will resume the same check.`
                }
                submissionId={retryVerification.submissionId}
                errors={data.errors}
                busy={busy}
                requestNewCode={retryVerification.requestNewCode}
              />
            ) : null}

            {lockedCase ? (
              <>
                <p className="chat-summary">{lockedCase.detail}</p>
                {retryVerification ? null : (
                  <VerificationForm
                    caseId={lockedCase.caseId}
                    action={lockedCase.scope.actions[0] ?? 'booking.update'}
                    description={`Confirming it is you covers ${ACTION_LABELS[lockedCase.scope.actions[0] ?? 'booking.update']} on record ${
                      lockedCase.scope.resourceSuffix
                    }.`}
                    submissionId={data.submissionId}
                    errors={data.errors}
                    busy={busy}
                    requestNewCode={lockedCase.canRequestNewCode}
                  />
                )}
              </>
            ) : null}

            {view ? <CasePanel data={data} busy={busy} /> : null}

            {data.coordination ? <CoordinationPanel data={data} busy={busy} /> : null}

            {!view && !lockedCase && !data.loadError && !retryVerification ? (
              <p className="chat-empty">
                No request yet. Details and any fee appear here before anything is submitted.
              </p>
            ) : null}
          </aside>
        </div>
      </main>
    </>
  );
}

function CasePanel({ data, busy }: { data: ChatRouteData; busy: boolean }) {
  const view = data.view;
  if (!view) return null;
  const action = view.action;

  return (
    <div className="chat-case">
      <p className="chat-summary">{view.requestSummary}</p>
      <div className="chat-meta">
        <Status tone={actionStateTone(action.state)} label={ACTION_STATE_LABELS[action.state]} />
        <span className="chat-meta-text">Updated {formatTimestamp(view.updatedAt)}</span>
      </div>

      {view.resume.resumable ? <p className="chat-resume">{view.resume.summary}</p> : null}

      {view.verification ? (
        <p className="chat-verification">
          <span className="chat-verification-label">Identity</span>
          <span>
            {VERIFICATION_STATUS_LABELS[view.verification.status]} for{' '}
            {view.verification.actions.map((actionKind) => ACTION_LABELS[actionKind]).join(', ')} on record{' '}
            {view.verification.resourceSuffix}
            {view.verification.verified
              ? `, valid until ${formatTimestamp(view.verification.expiresAt)}`
              : ''}
            .
          </span>
        </p>
      ) : null}

      <p className="chat-note">{action.note}</p>

      {view.verificationRequired && view.verificationScope && data.retryVerification === undefined ? (
        <VerificationForm
          caseId={view.caseId}
          action={view.verificationScope.actions[0] ?? 'booking.update'}
          description={`${ACTION_LABELS[view.verificationScope.actions[0] ?? 'booking.update']} on record ${
            view.verificationScope.resourceSuffix
          } needs a fresh check before it is submitted.`}
          submissionId={data.submissionId}
          errors={data.errors}
          busy={busy}
        />
      ) : null}

      {action.details.length > 0 ? (
        <dl className="chat-details">
          {action.details.map((detail) => (
            <div key={detail.label}>
              <dt>{detail.label}</dt>
              <dd>{detail.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      {action.fee ? (
        <p className="chat-fee">
          <span>Change fee</span>
          <strong>{action.fee.text}</strong>
        </p>
      ) : null}

      {action.effects.length > 0 ? (
        <ul className="chat-effects">
          {action.effects.map((effect) => (
            <li key={effect}>{effect}</li>
          ))}
        </ul>
      ) : null}

      {action.operation ? (
        <dl className="chat-details chat-details-operation">
          <div>
            <dt>Booking system</dt>
            <dd>{operationDetailLabel(action.operation.statusDetail)}</dd>
          </div>
          {action.operation.externalReference ? (
            <div>
              <dt>Reference</dt>
              <dd>
                <code>{action.operation.externalReference}</code>
              </dd>
            </div>
          ) : null}
        </dl>
      ) : null}

      {action.blockedReason ? (
        <p className="chat-blocked">{action.blockedReason.detail}</p>
      ) : null}

      {action.options.length > 0 ? (
        <div className="chat-options">
          <h3>{action.state === 'failed' ? 'Times still available' : 'Times available'}</h3>
          <ul>
            {action.options.map((option) => (
              <li key={option.optionId}>
                <Form method="post" replace>
                  <input type="hidden" name="intent" value="send" />
                  <input type="hidden" name="clientMessageId" value={data.clientMessageId} />
                  <input type="hidden" name="text" value={`${option.label} suits me, please change it.`} />
                  <button type="submit" className="chat-button-secondary" disabled={busy}>
                    {option.label}
                    {option.fee ? ` · ${option.fee.text}` : ''}
                  </button>
                </Form>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {action.canConfirm ? (
        <Form method="post" className="chat-confirm">
          <input type="hidden" name="intent" value="confirm" />
          <input type="hidden" name="caseId" value={view.caseId} />
          <input type="hidden" name="proposalId" value={action.proposalId ?? ''} />
          <input type="hidden" name="parametersDigest" value={action.parametersDigest ?? ''} />
          <div className="chat-ack">
            <input
              type="checkbox"
              id="chat-acknowledge"
              name="acknowledge"
              aria-invalid={data.errors.acknowledge ? true : undefined}
              aria-describedby={data.errors.acknowledge ? 'chat-acknowledge-error' : undefined}
            />
            <label htmlFor="chat-acknowledge">
              I accept these effects{action.fee ? ` and the fee of ${action.fee.text}` : ''}.
            </label>
          </div>
          {data.errors.acknowledge ? (
            <p className="chat-field-error" id="chat-acknowledge-error">
              {data.errors.acknowledge}
            </p>
          ) : null}
          <button type="submit" className="chat-button-primary" disabled={busy}>
            {busy ? 'Confirming…' : 'Confirm change'}
          </button>
        </Form>
      ) : null}
    </div>
  );
}

/**
 * The merchant inquiry.
 *
 * The panel shows one of two things about work in progress: the proposal the customer has to
 * decide on, with the recipient, the channel, the exact message and the expiry; or where the
 * inquiry they already made stands. Never both, so a question still waiting for consent is
 * never described as one that was approved. A case with no inquiry the customer is still
 * deciding or waiting on offers the one control that starts a fresh question, which is how a
 * cancelled, declined or lapsed inquiry can be asked again.
 *
 * Nothing is shown here that the server did not put in the coordination view, and the panel
 * is absent entirely when the deployment has the flow off.
 */
function CoordinationPanel({ data, busy }: { data: ChatRouteData; busy: boolean }) {
  const coordination = data.coordination;
  if (!coordination) return null;
  const { proposal, status } = coordination;
  // The case comes from the verified view, never from a control in this panel.
  const caseId = data.view?.caseId;
  if (caseId === undefined) return null;
  // Nothing to ask and nothing to report: render no section at all, so a deployment with
  // the flow configured but switched off looks exactly as it did before.
  if (!proposal && !status && !coordination.available && coordination.availableDetail === null) return null;

  return (
    <section className="chat-coordination" aria-labelledby="coordination-heading">
      <h3 id="coordination-heading">Question for a merchant</h3>

      {proposal ? (
        <CoordinationProposal data={data} caseId={caseId} proposal={proposal} busy={busy} />
      ) : status ? (
        <CoordinationStatus caseId={caseId} status={status} busy={busy} />
      ) : null}

      {!proposal && coordination.available ? (
        <>
          <p className="chat-note">{coordination.availableDetail}</p>
          <Form method="post" replace>
            <input type="hidden" name="intent" value="coordination-inquiry" />
            <input type="hidden" name="caseId" value={caseId} />
            {/* This render's request: a resubmission resolves to the proposal it produced,
                and a freshly rendered control opens a new inquiry. */}
            <input type="hidden" name="requestId" value={data.coordinationRequestId} />
            <button type="submit" className="chat-button-secondary" disabled={busy}>
              {busy ? 'Preparing…' : 'Ask about step-free entry'}
            </button>
          </Form>
        </>
      ) : null}

      {/* No control to press: say why. A closed inquiry can also be waiting on an earlier
          send, and the customer is owed the reason the next question is not on offer. */}
      {!proposal && !coordination.available && coordination.availableDetail ? (
        <p className="chat-hint">{coordination.availableDetail}</p>
      ) : null}
    </section>
  );
}

/** The proposal, with the exact terms the customer would approve. */
function CoordinationProposal({
  data,
  caseId,
  proposal,
  busy,
}: {
  data: ChatRouteData;
  caseId: string;
  proposal: CoordinationProposalView;
  busy: boolean;
}) {
  const error = data.errors.coordinationAcknowledge;
  return (
    <div className="chat-proposal">
      <p className="chat-summary">Review exactly what would be sent before you decide.</p>
      <dl className="chat-details">
        <div>
          <dt>Merchant</dt>
          <dd>{proposal.recipient.displayName}</dd>
        </div>
        <div>
          <dt>Channel</dt>
          <dd>{proposal.recipient.channel}</dd>
        </div>
        <div>
          <dt>Purpose</dt>
          <dd>{proposal.purpose}</dd>
        </div>
        <div>
          <dt>Expires</dt>
          <dd>{formatTimestamp(proposal.expiresAt)}</dd>
        </div>
      </dl>

      <div className="chat-exact">
        <p className="chat-exact-label">The exact message</p>
        <p className="chat-exact-subject">{proposal.subject}</p>
        <p className="chat-exact-body">{proposal.message}</p>
      </div>
      <p className="chat-hint">{proposal.disclosure}</p>

      {proposal.canConsent ? (
        <Form method="post" className="chat-confirm">
          <input type="hidden" name="intent" value="coordination-consent" />
          <input type="hidden" name="caseId" value={caseId} />
          <input type="hidden" name="proposalId" value={proposal.proposalId} />
          <input type="hidden" name="consentDigest" value={proposal.consentDigest} />
          <div className="chat-ack">
            <input
              type="checkbox"
              id="coordination-acknowledge"
              name="acknowledge"
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'coordination-acknowledge-error' : undefined}
            />
            <label htmlFor="coordination-acknowledge">
              Send this exact question to {proposal.recipient.displayName}.
            </label>
          </div>
          {error ? (
            <p className="chat-field-error" id="coordination-acknowledge-error">
              {error}
            </p>
          ) : null}
          <button type="submit" className="chat-button-primary" disabled={busy}>
            {busy ? 'Sending…' : 'Approve and send'}
          </button>
        </Form>
      ) : null}

      {proposal.blockedReason ? <p className="chat-blocked">{proposal.blockedReason.detail}</p> : null}

      <Form method="post" replace>
        <input type="hidden" name="intent" value="coordination-decline" />
        <input type="hidden" name="caseId" value={caseId} />
        <input type="hidden" name="proposalId" value={proposal.proposalId} />
        <button type="submit" className="chat-button-secondary" disabled={busy}>
          No thanks, do not contact them
        </button>
      </Form>
    </div>
  );
}

/** Where the inquiry stands, and the one decision still open on it. */
function CoordinationStatus({
  caseId,
  status,
  busy,
}: {
  caseId: string;
  status: CoordinationStatusView;
  busy: boolean;
}) {
  // The question was approved only once consent was recorded; before that it is a proposal
  // the customer has not agreed to.
  const approved = status.state === 'waiting_on_merchant' || status.state === 'answered';
  return (
    <>
      <div className="chat-meta">
        <Status tone={coordinationTone(status.state)} label={COORDINATION_STATE_LABELS[status.state]} />
        {status.pendingEffect ? (
          <span className="chat-meta-text">A message may have been sent and is being checked.</span>
        ) : null}
      </div>
      <p className="chat-summary">{status.headline}</p>
      <p className="chat-note">{status.detail}</p>

      {status.recipient && status.purpose ? (
        <dl className="chat-details">
          <div>
            <dt>Merchant</dt>
            <dd>{status.recipient.displayName}</dd>
          </div>
          <div>
            <dt>Channel</dt>
            <dd>{status.recipient.channel}</dd>
          </div>
          <div>
            <dt>Purpose</dt>
            <dd>{status.purpose}</dd>
          </div>
        </dl>
      ) : null}

      {status.question ? (
        <div className="chat-exact">
          <p className="chat-exact-label">
            {approved ? 'The question you approved' : 'The question we proposed'}
          </p>
          <p className="chat-exact-body">“{status.question}”</p>
        </div>
      ) : null}

      {status.answer ? (
        <div className="chat-answer">
          <p className="chat-answer-text">{status.answer.text}</p>
          <p className="chat-hint">
            {status.answer.answeredBy} · {formatTimestamp(status.answer.answeredAt)}
          </p>
        </div>
      ) : null}

      {status.expiresAt ? (
        <p className="chat-hint">The approval expires {formatTimestamp(status.expiresAt)}.</p>
      ) : null}
      <p className="chat-note">{status.nextStep}</p>

      <div className="chat-coordination-actions">
        {status.canRefresh ? (
          <Form method="post" replace>
            <input type="hidden" name="intent" value="coordination-refresh" />
            <input type="hidden" name="caseId" value={caseId} />
            <button type="submit" className="chat-button-secondary" disabled={busy}>
              {busy ? 'Checking…' : 'Check for a reply'}
            </button>
          </Form>
        ) : null}
        {status.canCancel ? (
          <Form method="post" replace>
            {/* The intent names the inquiry this control was drawn for, so a page left open
                across a cancel and a later inquiry cannot cancel the later one. */}
            <input
              type="hidden"
              name="intent"
              value={
                status.proposalId === null
                  ? 'coordination-cancel'
                  : `coordination-cancel:${status.proposalId}`
              }
            />
            <input type="hidden" name="caseId" value={caseId} />
            <button type="submit" className="chat-button-secondary" disabled={busy}>
              Cancel this question
            </button>
          </Form>
        ) : null}
      </div>
    </>
  );
}

function VerificationForm({
  caseId,
  action,
  description,
  submissionId,
  errors,
  busy,
  requestNewCode = false,
}: {
  caseId: string;
  action: keyof typeof ACTION_LABELS;
  description: string;
  submissionId: string;
  errors: ChatFieldErrors;
  busy: boolean;
  requestNewCode?: boolean;
}) {
  return (
    <section className="chat-verify" aria-labelledby="verify-heading">
      <h3 id="verify-heading">Confirm it is you</h3>
      <p>{description}</p>
      <Form method="post">
        <input type="hidden" name="intent" value={requestNewCode ? 'renew-verification' : 'verify'} />
        <input type="hidden" name="caseId" value={caseId} />
        <input type="hidden" name="action" value={action} />
        <input type="hidden" name="submissionId" value={submissionId} />
        {requestNewCode ? null : (
          <div className="chat-field">
            <label htmlFor="chat-code">Code we sent you</label>
            <input
              id="chat-code"
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              aria-invalid={errors.code ? true : undefined}
              aria-describedby={errors.code ? 'chat-code-error' : 'chat-code-hint'}
              required
            />
            {errors.code ? (
              <p className="chat-field-error" id="chat-code-error">
                {errors.code}
              </p>
            ) : (
              <p className="chat-hint" id="chat-code-hint">
                The code is checked, then discarded. It is never added to the conversation.
              </p>
            )}
          </div>
        )}
        <button type="submit" className="chat-button-primary" disabled={busy}>
          {requestNewCode ? (busy ? 'Sending…' : 'Send a new code') : (busy ? 'Verifying…' : 'Verify')}
        </button>
      </Form>
    </section>
  );
}

function Status({ tone, label }: { tone: Tone; label: string }) {
  return <span className={`chat-status chat-status-${tone}`}>{label}</span>;
}

function Alert({
  tone,
  title,
  message,
  children,
}: {
  tone: Tone | 'error';
  title: string;
  message: string;
  children?: ReactNode;
}) {
  return (
    <div className={`chat-alert chat-alert-${tone}`} role="alert">
      <p className="chat-alert-title">{title}</p>
      <p>{message}</p>
      {children}
    </div>
  );
}

function Notice({ notice }: { notice: ChatNotice }) {
  const tone: Tone = notice.tone === 'error' || notice.tone === 'warning' ? 'danger' : 'info';
  return (
    <div className={`chat-alert chat-alert-${notice.tone === 'warning' ? 'warning' : tone}`} role="status">
      <p>{notice.message}</p>
    </div>
  );
}
