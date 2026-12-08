/**
 * The browser session cookie.
 *
 * The cookie holds an opaque, server-issued session id. It is `HttpOnly`, so a script in
 * the page cannot read it, `SameSite=Lax`, so another site cannot post with it, and
 * `Secure` whenever the request arrived over TLS. It names a conversation, never a
 * customer: the case still has to be verified before anything about it is shown.
 */

export const CHAT_SESSION_COOKIE = 'teekirol_chat';
const MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

export function readChatSession(request: Request): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === CHAT_SESSION_COOKIE) {
      const value = rest.join('=').trim();
      return value.length > 0 ? decodeURIComponent(value) : null;
    }
  }
  return null;
}

export function isSecureRequest(request: Request): boolean {
  const forwarded = request.headers.get('x-forwarded-proto');
  if (forwarded) return forwarded.split(',')[0]?.trim() === 'https';
  return new URL(request.url).protocol === 'https:';
}

export function chatCookieHeader(sessionId: string, secure: boolean): string {
  return [
    `${CHAT_SESSION_COOKIE}=${encodeURIComponent(sessionId)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${MAX_AGE_SECONDS}`,
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}

export function clearChatCookie(secure: boolean): string {
  return [
    `${CHAT_SESSION_COOKIE}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}
