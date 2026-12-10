/**
 * The database URL rules shared by the offline provisioner and the Conversations foundation.
 *
 * Both connect only to a plain, named, literal-loopback PostgreSQL database. Query parameters are
 * refused outright: `host`, `hostaddr`, `options`, `sslmode` and the rest are connection
 * overrides, so a URL that could still redirect the connection is not a loopback URL. The URL is
 * returned exactly as configured, never normalised, and is never logged.
 */

export const DATABASE_VARIABLE = 'DATABASE_URL';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export type DatabaseUrlResult =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly issue: string };

/** The database URL this process is allowed to use: loopback PostgreSQL, and nothing else. */
export function checkLoopbackDatabaseUrl(value: string): DatabaseUrlResult {
  const raw = value.trim();
  if (raw === '') {
    return { ok: false, issue: `${DATABASE_VARIABLE} is required: this process has no default database` };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, issue: `${DATABASE_VARIABLE} must be a postgresql URL` };
  }
  if (!/^postgres(ql)?:$/.test(url.protocol)) {
    return { ok: false, issue: `${DATABASE_VARIABLE} must be a postgresql URL` };
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    return {
      ok: false,
      issue: `${DATABASE_VARIABLE} must point at loopback PostgreSQL: this process never opens a remote connection`,
    };
  }
  if (url.search !== '' || url.hash !== '') {
    return {
      ok: false,
      issue: `${DATABASE_VARIABLE} must carry no query or fragment: a connection override cannot change where this run connects`,
    };
  }
  if (url.pathname.length <= 1) {
    return { ok: false, issue: `${DATABASE_VARIABLE} must name a database` };
  }
  return { ok: true, url: raw };
}
