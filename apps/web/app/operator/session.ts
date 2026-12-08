/**
 * Name of the httpOnly cookie carrying the operator SSO session token.
 *
 * The API issues the session; these routes only forward the token. There is no demo
 * cookie, fallback account or query-parameter login.
 */
export const OPERATOR_SESSION_COOKIE = 'teekirol_operator_session';

/** Read the bearer token from the request's cookies, or `null` when signed out. */
export function readOperatorSession(request: Request): string | null {
  const header = request.headers.get('cookie');
  if (header === null) return null;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    const name = part.slice(0, separator).trim();
    if (name !== OPERATOR_SESSION_COOKIE) continue;
    const raw = part.slice(separator + 1).trim();
    if (raw.length === 0) return null;
    try {
      return decodeURIComponent(raw);
    } catch {
      return null;
    }
  }
  return null;
}
