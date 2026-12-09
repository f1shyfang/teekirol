/**
 * The HTTP surfaces the rehearsal drives.
 *
 * Three of them, and the distinction is the point:
 *
 * - the Remix chat route, through the form it renders and the `teekirol_chat` cookie the
 *   browser would carry — the customer's normal entry point;
 * - the Nest API's chat-session endpoints, which is what the Remix route calls with the same
 *   session, used only where a form does not exist yet and reported as such;
 * - the operator console's authenticated JSON routes.
 *
 * The merchant callback is posted by `lib/callback.mjs` over raw bytes and is not a customer
 * surface at all.
 */
import { CHAT_COOKIE, API_URL, WEB_URL, OPERATOR_TOKEN } from './env.mjs';

export const CHAT_SESSION_HEADER = 'x-teekirol-chat-session';
export const OPERATOR_TOKEN_HEADER = 'authorization';

export function cookieFrom(response) {
  const header = response.headers.getSetCookie?.() ?? [];
  const values = header.length > 0 ? header : [response.headers.get('set-cookie') ?? ''];
  for (const value of values) {
    const match = new RegExp(`(?:^|;\\s*)${CHAT_COOKIE}=([^;]+)`).exec(value);
    if (match) return decodeURIComponent(match[1]);
  }
  return null;
}

/** ------------------------------------------------------------------ customer chat page */

export async function openChat(session) {
  const response = await fetch(`${WEB_URL}/concierge/chat`, {
    redirect: 'manual',
    headers: session ? { cookie: `${CHAT_COOKIE}=${session}` } : {},
  });
  const body = await response.text();
  return { status: response.status, body, session: cookieFrom(response) ?? session };
}

/** Posts the fields a rendered form would post, with the session cookie the browser holds. */
export async function submitForm(session, fields) {
  const form = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) form.append(name, String(value));
  const response = await fetch(`${WEB_URL}/concierge/chat`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: `${CHAT_COOKIE}=${session}`,
    },
    body: form.toString(),
  });
  const body = await response.text();
  return {
    status: response.status,
    body,
    location: response.headers.get('location'),
    session: cookieFrom(response) ?? session,
  };
}

export function textOf(html) {
  return String(html ?? '')
    .replace(/<script[\s\S]*?<\/script>/g, ' ')
    .replace(/<style[\s\S]*?<\/style>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ');
}

function attribute(tag, name) {
  const match = new RegExp(`(?:^|[\\s])${name}="([^"]*)"`).exec(tag);
  return match ? match[1] : null;
}

/** The first hidden input with this name, as the page rendered it. */
export function field(html, name) {
  const match = new RegExp(`name="${name}"[^>]*value="([^"]*)"`).exec(String(html ?? ''));
  return match ? match[1] : null;
}

/** Text with entities decoded and whitespace collapsed, for comparing copy to copy. */
export function normalise(value) {
  return textOf(value).trim();
}

/**
 * The forms a page renders, with their fields exactly as the browser would submit them.
 *
 * The rehearsal submits the rendered form rather than guessing an intent name: when the chat
 * route adds or renames a coordination control, this discovery still finds it, and the check
 * that matters (what the customer saw, and what the server then did) is unchanged.
 */
export function forms(html) {
  const found = [];
  const formPattern = /<form\b[^>]*>[\s\S]*?<\/form>/gi;
  let block;
  while ((block = formPattern.exec(String(html ?? ''))) !== null) {
    const markup = block[0];
    const fields = [];
    const controlPattern = /<(input|button|textarea|select)\b[^>]*>/gi;
    let control;
    while ((control = controlPattern.exec(markup)) !== null) {
      const tag = control[0];
      const name = attribute(tag, 'name');
      if (name === null || name === '') continue;
      const type = (attribute(tag, 'type') ?? (control[1].toLowerCase() === 'button' ? 'submit' : 'text')).toLowerCase();
      const declared = attribute(tag, 'value');
      fields.push({ name, type, value: declared ?? (type === 'checkbox' || type === 'radio' ? 'on' : '') });
    }
    found.push({
      method: (attribute(markup, 'method') ?? 'get').toLowerCase(),
      action: attribute(markup, 'action'),
      fields,
      label: textOf(markup),
    });
  }
  return found;
}

/** The values a form would post, with checkbox controls set as a user ticking them would. */
export function fieldsOf(form, overrides = {}) {
  const values = {};
  for (const field of form.fields) {
    if (field.type === 'submit' && field.value === '') continue;
    values[field.name] = field.value;
  }
  for (const field of form.fields) {
    if (field.type === 'checkbox') values[field.name] = 'on';
  }
  return { ...values, ...overrides };
}

/** --------------------------------------------------------------------- Nest chat session */

async function chatApi(method, path, session, body) {
  const response = await fetch(`${API_URL}${path}`, {
    method,
    redirect: 'manual',
    headers: {
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(session ? { [CHAT_SESSION_HEADER]: session } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text === '' ? null : JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  return { status: response.status, body: parsed };
}

export const coordinationPath = {
  panel: '/channels/web-chat/coordination',
  inquiry: '/channels/web-chat/coordination/inquiry',
  consent: '/channels/web-chat/coordination/consent',
  decline: '/channels/web-chat/coordination/decline',
  cancel: '/channels/web-chat/coordination/cancel',
};

export function coordinationPanel(session) {
  return chatApi('GET', coordinationPath.panel, session);
}

export function coordinationInquiry(session, caseId) {
  return chatApi('POST', coordinationPath.inquiry, session, { caseId });
}

export function coordinationConsent(session, { caseId, proposalId, consentDigest, acknowledged = true }) {
  return chatApi('POST', coordinationPath.consent, session, { caseId, proposalId, consentDigest, acknowledged });
}

export function coordinationDecline(session, { caseId, proposalId }) {
  return chatApi('POST', coordinationPath.decline, session, { caseId, proposalId });
}

export function coordinationCancel(session, caseId) {
  return chatApi('POST', coordinationPath.cancel, session, { caseId });
}

/** -------------------------------------------------------------------------- operator */

export function operatorHeaders() {
  return { authorization: `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json' };
}

export async function operatorRequest(method, path, body) {
  const response = await fetch(`${API_URL}${path}`, {
    method,
    headers: operatorHeaders(),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text === '' ? null : JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  return { status: response.status, body: parsed };
}

export async function operatorCase(caseId) {
  const response = await operatorRequest('GET', `/operator/cases/${caseId}`);
  return { status: response.status, detail: response.body?.data ?? null, body: response.body };
}

export async function operatorCases(status) {
  const response = await operatorRequest('GET', `/operator/cases?status=${status}&limit=200`);
  return response.body?.data?.entries ?? [];
}
