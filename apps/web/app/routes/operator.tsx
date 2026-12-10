import type { LinksFunction } from '@remix-run/node';
import { Link, NavLink, Outlet } from '@remix-run/react';

import operatorStylesUrl from '../operator/operator.css?url';

export const links: LinksFunction = () => [{ rel: 'stylesheet', href: operatorStylesUrl }];

/**
 * Shell for the operator console.
 *
 * Company scoping and permissions are enforced by the API from the session; this shell
 * only provides navigation and the page frame.
 */
export default function OperatorLayout() {
  return (
    <>
      <header className="app-header">
        <div className="app-frame operator-header">
          <Link className="wordmark" to="/">
            teekirol
          </Link>
          <nav className="operator-nav" aria-label="Operator console">
            <NavLink className="operator-nav-link" to="/operator/cases">
              Case queue
            </NavLink>
            <NavLink className="operator-nav-link" to="/operator/coach">
              Coach
            </NavLink>
          </nav>
        </div>
      </header>
      <main className="app-frame operator-main">
        <Outlet />
      </main>
    </>
  );
}
