/**
 * The database URL rules shared by the offline provisioner, the Conversations foundation and the
 * fixture provider's own ledger.
 *
 * Each connects only to a plain, named, literal-loopback PostgreSQL database. Query parameters are
 * refused outright: `host`, `hostaddr`, `options`, `sslmode` and the rest are connection
 * overrides, so a URL that could still redirect the connection is not a loopback URL. The URL is
 * returned exactly as configured, never normalised, and is never logged. A caller that has to prove
 * two URLs are different stores also asks for the database each one names.
 */

export const DATABASE_VARIABLE = 'DATABASE_URL';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * What the provisioner and the foundation answer: the URL, or a refusal that names the variable.
 *
 * The shape and the diagnostics are unchanged from the release that introduced this check, so every
 * caller that only reads `ok` and `url` keeps working.
 */
export type DatabaseUrlResult =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly issue: string };

/** The same answer, plus the database the URL names. */
export type NamedDatabaseUrlResult =
  | { readonly ok: true; readonly url: string; readonly database: string }
  | { readonly ok: false; readonly issue: string };

/** The database URL this process is allowed to use: loopback PostgreSQL, and nothing else. */
export function checkLoopbackDatabaseUrl(value: string): DatabaseUrlResult {
  const checked = checkLoopbackDatabaseUrlFor(DATABASE_VARIABLE, value);
  return checked.ok ? { ok: true, url: checked.url } : checked;
}

/**
 * The same rules for a separately supplied variable, such as the fixture provider's own ledger.
 *
 * The caller names the variable so a refusal says which one it is, and the database it names comes
 * back with the URL so a caller can prove it is not the application's. A database name that is not
 * valid percent-encoding is a refusal, not a name: two differently spelled names must never compare
 * equal only because neither could be decoded.
 */
export function checkLoopbackDatabaseUrlFor(variable: string, value: string): NamedDatabaseUrlResult {
  const raw = value.trim();
  if (raw === '') {
    return { ok: false, issue: `${variable} is required: this process has no default database` };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, issue: `${variable} must be a postgresql URL` };
  }
  if (!/^postgres(ql)?:$/.test(url.protocol)) {
    return { ok: false, issue: `${variable} must be a postgresql URL` };
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    return {
      ok: false,
      issue: `${variable} must point at loopback PostgreSQL: this process never opens a remote connection`,
    };
  }
  if (url.search !== '' || url.hash !== '') {
    return {
      ok: false,
      issue: `${variable} must carry no query or fragment: a connection override cannot change where this run connects`,
    };
  }
  if (url.pathname.length <= 1) {
    return { ok: false, issue: `${variable} must name a database` };
  }
  let database: string;
  try {
    database = decodeURIComponent(url.pathname.slice(1));
  } catch {
    return {
      ok: false,
      issue: `${variable} must percent-encode its database name: an undecodable name cannot be compared`,
    };
  }
  if (database === '') {
    return { ok: false, issue: `${variable} must name a database` };
  }
  return { ok: true, url: raw, database };
}
