import type { WhatsAppBusinessNumber } from './numbers.js';

/**
 * Approved message templates.
 *
 * WhatsApp permits a business to message a customer outside the reply window only with a
 * template the provider has approved. The approval is a property of one *version* of one
 * template: its body, its language and its parameter count. The channel therefore resolves a
 * template reference against this catalogue before it renders anything, and refuses a
 * template it cannot resolve, a version that is not approved, and a version whose body does
 * not match the content the caller supplied.
 *
 * A catalogue is configured by the deployment. A channel with no catalogue cannot send a
 * template at all: an unknown template is a refusal, never a free-form fallback.
 */

export interface WhatsAppApprovedTemplate {
  readonly templateId: string;
  /** Approved version. Part of the decision and of the send plan. */
  readonly version: number;
  readonly language: string;
  readonly approved: boolean;
  /** The exact body the provider renders for this approved version. */
  readonly body: string;
}

export interface WhatsAppTemplateCatalog {
  find(templateId: string, number?: WhatsAppBusinessNumber): Promise<WhatsAppApprovedTemplate | null>;
}

export type TemplateProjection =
  | { readonly kind: 'rendered'; readonly template: WhatsAppApprovedTemplate; readonly text: string }
  | {
      readonly kind: 'refused';
      readonly reason: 'template_unapproved';
      readonly detail: string;
    };

/**
 * Resolve and project the exact content an approved template would send.
 *
 * The caller's text has to be the approved body: a caller cannot smuggle arbitrary prose
 * under an approved template id, and a template whose approved body changed is refused
 * rather than sent with stale words.
 */
export async function projectTemplate(
  input: {
    readonly templateId: string | undefined;
    readonly text: string;
    readonly number: WhatsAppBusinessNumber;
    readonly catalog?: WhatsAppTemplateCatalog;
  },
): Promise<TemplateProjection> {
  if (input.templateId === undefined || input.templateId === '') {
    return { kind: 'refused', reason: 'template_unapproved', detail: 'a template reply must name its template' };
  }
  if (input.catalog === undefined) {
    return {
      kind: 'refused',
      reason: 'template_unapproved',
      detail: 'no approved template catalogue is configured for this channel',
    };
  }
  const template = await input.catalog.find(input.templateId, input.number);
  if (template === null) {
    return { kind: 'refused', reason: 'template_unapproved', detail: 'the template is not known to this channel' };
  }
  if (!template.approved) {
    return {
      kind: 'refused',
      reason: 'template_unapproved',
      detail: 'the named template version is not approved for sending',
    };
  }
  if (template.body !== input.text) {
    return {
      kind: 'refused',
      reason: 'template_unapproved',
      detail: 'the supplied content does not match the approved template body',
    };
  }
  return { kind: 'rendered', template, text: template.body };
}

/** A catalogue of fixed approved templates, for fixtures and static deployments. */
export function createTemplateCatalog(
  templates: readonly WhatsAppApprovedTemplate[],
): WhatsAppTemplateCatalog {
  const byId = new Map<string, WhatsAppApprovedTemplate>();
  for (const template of templates) byId.set(`${template.templateId}:${template.version}`, template);
  return {
    async find(templateId) {
      const exact = byId.get(`${templateId}:${latestVersion(templates, templateId)}`);
      return exact ?? null;
    },
  };
}

function latestVersion(templates: readonly WhatsAppApprovedTemplate[], templateId: string): number {
  let version = 0;
  for (const template of templates) {
    if (template.templateId === templateId && template.version > version) version = template.version;
  }
  return version;
}
