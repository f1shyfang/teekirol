import { FORBIDDEN_RECORD_KEY_PATTERN } from '@teekirol/shared-types';
import { isWellFormedUnicode, serviceBoundaryHeaders } from '@teekirol/guardrails';
import { z } from 'zod';

/**
 * Client for the AI service (`apps/ai-service`, assignment F).
 *
 * The `/v1/turns` endpoint is an internal trust boundary: it accepts the authenticated
 * actor, the case, the scoped verification and a live booking read, and returns what the
 * customer should be told. It must not be reachable by a customer directly, so this client
 * binds to the configured service URL, sends the service bearer token when one is
 * configured, and the pilot deployment keeps the service on loopback.
 *
 * Two rules this client enforces on the way back:
 * - a reply is used only if it is a valid `outbound-message` document;
 * - an execution success is never taken from the model. Only `TurnResult.confirmation`
 *   (which cites the proposal digest) and the results endpoint's `resolutionClaimKind` are
 *   evidence, and the caller still compares them with the operation record it wrote.
 */

/**
 * The model sees typed facts, not a transcript dump.
 *
 * Every structured part of a turn is filtered here: a credential-shaped key is dropped
 * instead of being forwarded, nesting and item counts are bounded, and a string value is
 * capped at the message ceiling. The customer's own admitted text is the only free text that
 * travels, and the caller has already had it guarded.
 */
const MAX_CONTEXT_DEPTH = 6;
const MAX_CONTEXT_ITEMS = 40;
const MAX_CONTEXT_STRING = 8_000;

/**
 * Keys that carry a person's name.
 *
 * The model gets typed facts: an id, a slot, a fee, a status. It does not get the customer's
 * name, because a name is not needed to phrase a reply and it would then sit in a prompt, a
 * provider log and a turn cache. `displayName` is optional in the actor contract, so omitting
 * it is a smaller change than it looks. The one address that still travels is `sender.address`,
 * which is this conversation's own opaque session reference on the channel it arrived on; it is
 * not a third party's routing record and the reply destination is re-derived from the session.
 */
const WITHHELD_CONTEXT_KEYS =
  /^(display_?name|first_?name|last_?name|full_?name|given_?name|family_?name|surname|customer_?name|contact_?name|person_?name)$/i;

export function sanitizeAssistantContext(value: unknown, depth = 0): unknown {
  if (depth > MAX_CONTEXT_DEPTH) return null;
  if (Array.isArray(value)) {
    return value.slice(0, MAX_CONTEXT_ITEMS).map((item) => sanitizeAssistantContext(item, depth + 1));
  }
  if (value !== null && typeof value === 'object') {
    const filtered: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_RECORD_KEY_PATTERN.test(key)) continue;
      if (WITHHELD_CONTEXT_KEYS.test(key)) continue;
      filtered[key] = sanitizeAssistantContext(child, depth + 1);
    }
    return filtered;
  }
  if (typeof value === 'string') return value.slice(0, MAX_CONTEXT_STRING);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  return null;
}

const outboundMessageLike = z.record(z.unknown());
const proposalLike = z.record(z.unknown());
const confirmationLike = z.record(z.unknown());

export const assistantTurnResultSchema = z
  .object({
    contractVersion: z.string(),
    turnId: z.string().min(1),
    caseId: z.string().min(1),
    kind: z.enum([
      'clarification',
      'options',
      'proposal',
      'confirmation_ready',
      'reply',
      'handoff',
      'unsupported',
      'blocked',
    ]),
    evaluatedAt: z.string(),
    intent: z
      .object({
        kind: z.string(),
        affirmation: z.boolean().default(false),
        declined: z.boolean().default(false),
      })
      .passthrough(),
    customerMessage: outboundMessageLike.nullable(),
    offers: z
      .array(
        z
          .object({
            offerId: z.string(),
            slot: z.object({ date: z.string(), startTime: z.string() }),
            fee: z.object({ amountMinor: z.number(), currency: z.string() }),
            totalDelta: z.object({ amountMinor: z.number(), currency: z.string() }),
            materialEffects: z.array(z.string()),
          })
          .passthrough(),
      )
      .default([]),
    proposal: proposalLike.nullable(),
    confirmation: confirmationLike.nullable(),
    reason: z.object({ code: z.string(), detail: z.string() }).passthrough().nullable().optional(),
    resolutionClaimKind: z
      .enum(['none', 'answer_from_record', 'action_confirmed', 'pending_update', 'next_step'])
      .default('none'),
    grounding: z.record(z.unknown()).optional(),
  })
  .passthrough();

export type AssistantTurnResult = z.infer<typeof assistantTurnResultSchema>;

export interface AssistantTurnRequest {
  readonly contractVersion: '1.0';
  readonly companyId: string;
  readonly caseId: string;
  readonly messageId: string;
  readonly channel: 'web_chat';
  readonly sender: { readonly channel: 'web_chat'; readonly address: string };
  readonly text: string;
  readonly contentType?: 'text';
  readonly requestedAt: string;
  readonly actor: unknown;
  readonly case: unknown;
  readonly verification?: unknown;
  readonly proposal?: unknown;
  readonly operations?: readonly unknown[];
  readonly handoff?: unknown;
  readonly live?: unknown;
}

export interface AssistantResultsRequest {
  /** The tenant the results belong to; it is what the request binding signs. */
  readonly companyId?: string;
  readonly observedAt: string;
  readonly results: readonly unknown[];
  readonly channel: 'web_chat';
  readonly sender: { readonly channel: 'web_chat'; readonly address: string };
}

export class AssistantUnavailableError extends Error {
  constructor(readonly detail: string) {
    super(`the conversation service is unavailable: ${detail}`);
    this.name = 'AssistantUnavailableError';
  }
}

export class AssistantRejectedError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail: string,
  ) {
    super(`the conversation service refused the turn (${status} ${code}): ${detail}`);
    this.name = 'AssistantRejectedError';
  }
}

/**
 * Refuse generated text the platform cannot represent consistently.
 *
 * A reply with an unpaired surrogate has no single UTF-8 encoding, so every length check the
 * guard made would describe a different string from the one a transport or a database would
 * see. Treating it as a service failure keeps the customer's admitted message and the
 * operation status intact while the reply is withheld.
 */
function assertSafeGeneratedText(result: AssistantTurnResult): void {
  const message = result.customerMessage;
  if (message === null) return;
  const content = message.content;
  if (content === null || typeof content !== 'object') return;
  const text = (content as { text?: unknown }).text;
  if (typeof text !== 'string') return;
  if (!isWellFormedUnicode(text)) {
    throw new AssistantUnavailableError('the generated reply was not well-formed Unicode');
  }
}

export interface AssistantClientOptions {
  readonly baseUrl: string;
  readonly token: string | null;
  readonly timeoutMs: number;
  /**
   * The request-binding secret. Without it a call is unsigned, which the service refuses: a
   * message call is only accepted under a signed tenant scope.
   */
  readonly signingSecret?: string | null;
  readonly fetchImpl?: typeof fetch;
}

export class AssistantClient {
  private readonly baseUrl: string;
  private readonly token: string | null;
  private readonly timeoutMs: number;
  private readonly signingSecret: string | null;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AssistantClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.token = options.token;
    this.timeoutMs = options.timeoutMs;
    this.signingSecret = options.signingSecret ?? null;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async turn(request: AssistantTurnRequest): Promise<AssistantTurnResult> {
    return this.post('/v1/turns', request, 'turn');
  }

  async results(turnId: string, request: AssistantResultsRequest): Promise<AssistantTurnResult> {
    return this.post(`/v1/turns/${encodeURIComponent(turnId)}/results`, request, 'results');
  }

  async health(): Promise<boolean> {
    try {
      const { ok } = await this.request('/health', { method: 'GET' });
      return ok;
    } catch {
      return false;
    }
  }

  private async post(
    path: string,
    body: unknown,
    stage: 'turn' | 'results',
  ): Promise<AssistantTurnResult> {
    // The service receives only bounded, filtered facts. The exact serialized bytes are what the
    // request binding signs, so the signed payload and the sent payload cannot differ.
    const payload = JSON.stringify(sanitizeAssistantContext(body));
    const companyId = (body as { companyId?: unknown }).companyId;
    const { ok, status, text } = await this.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
    }, typeof companyId === 'string' && companyId.length > 0 ? { path, companyId, payload, stage } : undefined);
    let parsed: unknown;
    try {
      parsed = text.trim() === '' ? {} : JSON.parse(text);
    } catch {
      throw new AssistantUnavailableError('the response was not JSON');
    }
    if (!ok) {
      const detail = (parsed as { detail?: unknown }).detail;
      const code =
        typeof detail === 'object' && detail !== null && 'code' in detail
          ? String((detail as { code: unknown }).code)
          : 'request_failed';
      throw new AssistantRejectedError(
        status,
        code,
        typeof detail === 'string' ? detail : JSON.stringify(detail ?? parsed),
      );
    }
    const result = assistantTurnResultSchema.safeParse(parsed);
    if (!result.success) {
      throw new AssistantUnavailableError('the response did not match the turn contract');
    }
    assertSafeGeneratedText(result.data);
    return result.data;
  }

  private async request(
    path: string,
    init: RequestInit,
    binding?: {
      path: string;
      companyId: string;
      payload: string;
      stage: 'turn' | 'results';
    },
  ): Promise<{ ok: boolean; status: number; text: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = {
        accept: 'application/json',
        ...((init.headers as Record<string, string> | undefined) ?? {}),
      };
      if (this.token !== null) headers.authorization = `Bearer ${this.token}`;
      if (this.signingSecret !== null && binding !== undefined) {
        // Bound to the exact method, path, tenant and body bytes, and short-lived.
        Object.assign(headers, serviceBoundaryHeaders({
          secret: this.signingSecret,
          method: init.method ?? 'GET',
          path: binding.path,
          companyId: binding.companyId,
          // The logical stage is signed beside the request id: a signature obtained for one
          // operation cannot be presented as another.
          stage: binding.stage,
          body: binding.payload,
        }));
      }
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, { ...init, headers, signal: controller.signal });
      const text = await response.text();
      return { ok: response.ok, status: response.status, text };
    } catch (error) {
      const detail =
        controller.signal.aborted
          ? `no response within ${this.timeoutMs}ms`
          : error instanceof Error
            ? error.message
            : String(error);
      throw new AssistantUnavailableError(detail);
    } finally {
      clearTimeout(timer);
    }
  }
}
