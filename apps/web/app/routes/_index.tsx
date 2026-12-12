import type { MetaFunction } from '@remix-run/node';
import { Link } from '@remix-run/react';

export const meta: MetaFunction = () => [
  { title: 'teekirol' },
  {
    name: 'description',
    content:
      'Teekirol support conversations for your product. Start with the local Conversations API and the Node.js and Python SDK previews.',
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
            <img src="/teekirol-mark.png" width={32} height={32} alt="" />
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
      </main>
    </>
  );
}
