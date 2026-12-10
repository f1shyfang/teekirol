/**
 * Discovery of the coordination controls the chat page renders, and of the regions a public
 * assertion may read.
 *
 * The UI pass owns the markup, so this module does not assume a field order. It reads the
 * page, finds the forms the chat route would receive, and classifies them by the intent value
 * the page rendered, then checks that the form carries the fields that intent needs:
 *
 * - `coordination-inquiry` with the case id, plus the `requestId` of that render;
 * - `coordination-consent` with the proposal id, the consent digest and the acknowledgement;
 * - `coordination-decline` with the proposal id;
 * - `coordination-cancel` or `coordination-cancel:<proposalId>` with the case id, and the
 *   proposal id it may also post;
 * - `coordination-refresh` with the case id.
 *
 * A control is returned as the page rendered it, so its action and its hidden tokens are
 * submitted unchanged. A form whose intent is a coordination intent but whose fields do not
 * match is not guessed at from its other fields: a cancel form may carry a `proposalId`
 * without becoming a decline. Forms that carry no coordination intent fall back to what they
 * contain and what they say, as before.
 *
 * Discovery is not a fallback: a scenario that needs a control treats its absence as a failed
 * check, because the customer journey the specification asks for is the rendered form. There
 * is no direct-post path here, so a missing control can only be reported, never posted around.
 */
import { fieldsOf, forms, textOf } from './http.mjs';

const COORDINATION_KEYS = new Set(['proposalId', 'consentDigest', 'acknowledge', 'acknowledged']);
const KNOWN_OTHER_INTENTS = new Set(['send', 'verify', 'renew-verification', 'start-new-chat', 'confirm']);
const CANCEL_INTENT_PREFIX = 'coordination-cancel:';

/**
 * The coordination intents the chat route accepts, the control each one is, the fields it must
 * carry, and the fields it may carry. Anything else in the form means the render is not the
 * control this intent names.
 */
const COORDINATION_INTENTS = [
  {
    control: 'inquiry',
    matches: (intent) => intent === 'coordination-inquiry',
    required: ['caseId'],
    optional: ['requestId'],
  },
  {
    control: 'consent',
    matches: (intent) => intent === 'coordination-consent',
    required: ['caseId', 'proposalId', 'consentDigest'],
    optional: ['acknowledge', 'acknowledged'],
  },
  {
    control: 'decline',
    matches: (intent) => intent === 'coordination-decline',
    required: ['caseId', 'proposalId'],
    optional: [],
  },
  {
    control: 'cancel',
    matches: (intent) =>
      intent === 'coordination-cancel' || intent.startsWith(CANCEL_INTENT_PREFIX),
    required: ['caseId'],
    optional: ['proposalId'],
  },
  {
    control: 'refresh',
    matches: (intent) => intent === 'coordination-refresh',
    required: ['caseId'],
    optional: [],
  },
];

function names(form) {
  return new Set(form.fields.map((field) => field.name));
}

function intentOf(form) {
  const field = form.fields.find((candidate) => candidate.name === 'intent');
  return field?.value ?? null;
}

/** Whether the form posts exactly the fields this coordination intent needs, and no others. */
function carriesFields(form, declared) {
  const keys = names(form);
  if (!declared.required.every((key) => keys.has(key))) return false;
  return [...keys].every(
    (key) => key === 'intent' || declared.required.includes(key) || declared.optional.includes(key),
  );
}

export function discoverControls(html) {
  const rendered = forms(html).filter((form) => form.method === 'post');
  const controls = { inquiry: null, consent: null, decline: null, cancel: null, refresh: null };
  for (const form of rendered) {
    const keys = names(form);
    const intent = intentOf(form);
    if (intent !== null && KNOWN_OTHER_INTENTS.has(intent)) continue;
    const declared = COORDINATION_INTENTS.find((candidate) => candidate.matches(intent));
    if (declared !== undefined) {
      // The page named the control: keep it whole, action and hidden tokens included, and do
      // not re-classify a form whose fields do not match the intent it rendered.
      if (carriesFields(form, declared)) controls[declared.control] ??= form;
      continue;
    }
    if (keys.has('proposalId') && keys.has('consentDigest')) {
      controls.consent ??= form;
      continue;
    }
    if (keys.has('proposalId')) {
      controls.decline ??= form;
      continue;
    }
    if (keys.has('code') || keys.has('parametersDigest') || keys.has('clientMessageId')) continue;
    const coordinationOnly = [...keys].every(
      (key) => key === 'intent' || key === 'caseId' || key === 'requestId' || COORDINATION_KEYS.has(key),
    );
    if (!coordinationOnly) continue;
    if (/cancel/i.test(form.label)) {
      controls.cancel ??= form;
      continue;
    }
    if (/ask|inquir|contact|merchant|step-free/i.test(form.label)) controls.inquiry ??= form;
    else if (/check|refresh|reply/i.test(form.label)) controls.refresh ??= form;
  }
  return controls;
}

/** The exact fields the page would post for one control, with the rehearsal's overrides. */
export function controlFields(control, overrides = {}) {
  return control === null ? null : fieldsOf(control, overrides);
}

/**
 * The HTML of one region, found by its class name.
 *
 * A public assertion must read the panel the customer sees, not the whole page: the same
 * merchant name legitimately appears in the recipient line and in the attribution line, and
 * the transcript is a different surface with a different rule. Regions here are not nested,
 * so the first closing `</section>` ends the region.
 */
export function sectionByClass(html, className) {
  const source = String(html ?? '');
  const needle = `class="${className}"`;
  const at = source.indexOf(needle);
  if (at === -1) return '';
  const open = source.lastIndexOf('<section', at);
  if (open === -1) return '';
  const close = source.indexOf('</section>', at);
  if (close === -1) return '';
  return source.slice(open, close + '</section>'.length);
}

/** The visible text of one region, or '' when the region is not rendered. */
export function sectionText(html, className) {
  return textOf(sectionByClass(html, className));
}

export function coordinationSection(html) {
  return sectionByClass(html, 'chat-coordination');
}

export function coordinationSectionText(html) {
  return sectionText(html, 'chat-coordination');
}

export function transcriptSectionText(html) {
  return sectionText(html, 'chat-panel chat-panel-transcript');
}
