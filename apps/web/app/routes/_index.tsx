import type { MetaFunction } from '@remix-run/node';
import { Link } from '@remix-run/react';

export const meta: MetaFunction = () => [
  { title: 'teekirol' },
  { name: 'description', content: 'Customer experience administration' },
];

export default function Index() {
  return (
    <>
      <header className="app-header">
        <div className="app-frame">
          <Link className="wordmark" to="/">teekirol</Link>
        </div>
      </header>
      <main className="app-frame">
        <div className="home-cover">
          <h1>Customer experience administration</h1>
          <p>
            <Link to="/docs/conversations" style={{ color: 'var(--teekirol-color-focus)' }}>
              Conversations SDK docs
            </Link>
          </p>
        </div>
      </main>
    </>
  );
}
