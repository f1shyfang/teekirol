import type { ReactNode } from 'react';

import type { Tone } from './format';

/** Compact non-interactive state label. The wording comes from `format.ts`. */
export function StatusBadge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`status status-${tone}`}>{children}</span>;
}

export function Panel({
  id,
  title,
  description,
  action,
  children,
}: {
  id: string;
  title: string;
  description?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="operator-panel" aria-labelledby={id}>
      <div className="operator-panel-head">
        <div>
          <h2 id={id} className="operator-panel-title">
            {title}
          </h2>
          {description === undefined ? null : <p className="operator-panel-description">{description}</p>}
        </div>
        {action === undefined ? null : <div className="operator-panel-action">{action}</div>}
      </div>
      {children}
    </section>
  );
}

/**
 * A message that leads with what happened. Only an error interrupts a screen reader, so
 * a success or informational notice is announced politely.
 */
export function Alert({ tone, title, children }: { tone: Tone; title: string; children?: ReactNode }) {
  return (
    <div
      className={`operator-alert operator-alert-${tone}`}
      role={tone === 'danger' ? 'alert' : 'status'}
    >
      <p className="operator-alert-title">{title}</p>
      {children === undefined ? null : <div className="operator-alert-body">{children}</div>}
    </div>
  );
}

export function DataList({ items }: { items: readonly { readonly label: string; readonly value: ReactNode }[] }) {
  return (
    <dl className="operator-data">
      {items.map((item) => (
        <div key={item.label} className="operator-data-row">
          <dt>{item.label}</dt>
          <dd>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="operator-empty">
      <p className="operator-empty-title">{title}</p>
      {children === undefined ? null : <div className="operator-empty-body">{children}</div>}
    </div>
  );
}

/** Shown when no operator session cookie is present. There is no demo bypass. */
export function SignedOutState() {
  return (
    <>
      <div className="operator-page-head">
        <div>
          <h1 className="operator-title">Operator console</h1>
          <p className="operator-lede">Sign in with your company account to use the case queue.</p>
        </div>
      </div>
      <Alert tone="info" title="Sign in to the operator console">
        <p>
          This console uses your company single sign-on session. Ask your administrator for access, then reload
          this page.
        </p>
      </Alert>
    </>
  );
}

export function AccessDeniedState() {
  return (
    <>
      <div className="operator-page-head">
        <div>
          <h1 className="operator-title">Operator console</h1>
        </div>
      </div>
      <Alert tone="danger" title="You do not have access to this case">
        <p>Your session does not carry permission for this company or case. Ask your administrator to review it.</p>
      </Alert>
    </>
  );
}

export function LoadErrorState({ message, retryHref }: { message: string; retryHref: string }) {
  return (
    <>
      <div className="operator-page-head">
        <div>
          <h1 className="operator-title">Operator console</h1>
        </div>
      </div>
      <Alert tone="danger" title={message}>
        <p>
          <a className="operator-table-link" href={retryHref}>
            Try again
          </a>
        </p>
      </Alert>
    </>
  );
}
