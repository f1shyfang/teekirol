import type { MetaFunction } from '@remix-run/node';
import { Link } from '@remix-run/react';

export const meta: MetaFunction = () => [
  { title: 'teekirol' },
  {
    name: 'description',
    content:
      'Teekirol support conversations for your product. The working chat and operator queue run from the local fixture, and the queue also needs operator sign-in.',
  },
];

export default function Index() {
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="app-header">
        <div className="app-frame app-header-inner">
          <Link className="wordmark" to="/">
            teekirol
          </Link>
          <nav className="app-nav" aria-label="Primary">
            <Link className="app-nav-link app-nav-link-primary" to="/docs/conversations">
              Developer docs
            </Link>
          </nav>
        </div>
      </header>
      <main className="app-frame home" id="main" tabIndex={-1}>
        <div className="home-cover">
          <h1>Build support conversations into your app.</h1>
          <p className="home-lede">
            The local Conversations API and the Node.js and Python SDK previews cover the support
            conversation from the first message through verification and an adviser handoff.
          </p>
          <div className="home-actions">
            <Link className="home-action-primary" to="/docs/conversations">
              Read the developer docs
            </Link>
            <div className="home-action-links">
              <a className="home-action-link" href="/docs/conversations#reference">
                API reference
              </a>
              <a className="home-action-link" href="/docs/conversations#install">
                SDK quickstart
              </a>
            </div>
          </div>
        </div>
        <section className="home-paths" aria-labelledby="home-paths-heading">
          <h2 className="home-paths-heading" id="home-paths-heading">
            App entry points
          </h2>
          <ul className="home-paths-list">
            <li>
              <Link className="home-paths-link" to="/concierge/chat">
                Concierge chat
              </Link>
            </li>
            <li>
              <Link className="home-paths-link" to="/operator/cases">
                Operator case queue
              </Link>
            </li>
          </ul>
          <p className="home-paths-note">
            Both destinations use the local fixture. Its API is backed by PostgreSQL and the AI
            service. The operator case queue also needs an operator sign-in.
          </p>
        </section>
      </main>
    </>
  );
}
