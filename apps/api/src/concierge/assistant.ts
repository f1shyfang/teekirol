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

export interface AssistantClientOptions {
  readonly baseUrl: string;
  readonly token: string | null;
  readonly timeoutMs: number;
  readonly fetchImpl?: typeof fetch;
}

export class AssistantClient {
  private readonly baseUrl: string;
  private readonly token: string | null;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AssistantClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.token = options.token;
    this.timeoutMs = options.timeoutMs;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async turn(request: AssistantTurnRequest): Promise<AssistantTurnResult> {
    return this.post('/v1/turns', request);
  }

  async results(turnId: string, request: AssistantResultsRequest): Promise<AssistantTurnResult> {
    return this.post(`/v1/turns/${encodeURIComponent(turnId)}/results`, request);
  }

  async health(): Promise<boolean> {
    try {
      const { ok } = await this.request('/health', { method: 'GET' });
      return ok;
    } catch {
      return false;
    }
  }

  private async post(path: string, body: unknown): Promise<AssistantTurnResult> {
    const { ok, status, text } = await this.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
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
    return result.data;
  }

  private async request(path: string, init: RequestInit): Promise<{ ok: boolean; status: number; text: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = {
        accept: 'application/json',
        ...((init.headers as Record<string, string> | undefined) ?? {}),
      };
      if (this.token !== null) headers.authorization = `Bearer ${this.token}`;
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
