import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Controller, Get, Inject, Post, Req, Res } from '@nestjs/common';

import { CONVERSATION_API_PATH } from '../outcomes.js';
import { extractConversationWireHeaders } from './headers.js';
import { conversationWireRequestFor } from './raw-body.js';
import {
  applyConversationWireHeaders,
  sendConversationTransportError,
} from './wire-errors.js';
import { CONVERSATION_WIRE_POLICY, type ConversationWirePolicy } from './wire-policy.js';
import type { ConversationWireAnswer } from './wire-answer.js';

/**
 * The eight declared v1 operations, and nothing else.
 *
 * The controller owns no decision. Each route names a method and a suffix that the contract's table
 * names, hands the request the pre-parser adapter captured to the one wire policy, and writes the
 * answer back. It never reads `@Body()`: Nest's JSON parser runs after the adapter and would hand over a
 * decoded, possibly inflated entity, while the contract's size, coding and shape order is decided on the
 * captured bytes alone. It never returns a value either — with both `@Req()` and `@Res()` the framework
 * writes nothing of its own, so the answer's status, headers and body are exactly what the policy built.
 *
 * The wire path this controller is the last link of: the enabled fixture's root composes the foundation
 * and its fixture stages, proves them (application migration, provider ledger schema, Guardrails
 * revision, a live provisioned kid and the reachable signed deterministic assistant), and only then
 * registers this controller together with the policy token it injects. The pre-parser capture adapter
 * is put on this base path with `app.use` before the first `listen` — which is what runs Nest's `init`
 * and installs the JSON parser — exactly as the fixture merchant callback's own adapter is, so these
 * routes read the captured entity and never the framework's decoded one. Every other route, the
 * merchant callback included, keeps the body handling it had.
 *
 * The provider token below is the one the mount binds; the controller injects it, so a mount that failed
 * to bind the policy fails at boot instead of answering requests with an empty decision. No baseline or
 * ordinary pilot registers either of them, and no environment variable selects this file.
 */

/** The path the base route lives under, without the leading slash the decorator expects. */
const CONTROLLER_PATH = CONVERSATION_API_PATH.replace(/^\//, '');

@Controller(CONTROLLER_PATH)
export class ConversationsWireController {
  constructor(
    @Inject(CONVERSATION_WIRE_POLICY) private readonly policy: ConversationWirePolicy,
  ) {}

  /** `startConversation`: the only operation whose scope has no conversation id. */
  @Post()
  async start(@Req() request: IncomingMessage, @Res() response: ServerResponse): Promise<void> {
    await this.answer(request, response);
  }

  /** `sendMessage`. */
  @Post(':conversationId/messages')
  async send(@Req() request: IncomingMessage, @Res() response: ServerResponse): Promise<void> {
    await this.answer(request, response);
  }

  /** `retryMessage`: the bodyless retry of one message id. */
  @Post(':conversationId/messages/:clientMessageId/retry')
  async retryMessage(@Req() request: IncomingMessage, @Res() response: ServerResponse): Promise<void> {
    await this.answer(request, response);
  }

  /** `getConversation`. */
  @Get(':conversationId')
  async getConversation(@Req() request: IncomingMessage, @Res() response: ServerResponse): Promise<void> {
    await this.answer(request, response);
  }

  /** `listMessages`: the only operation that carries a query. */
  @Get(':conversationId/messages')
  async listMessages(@Req() request: IncomingMessage, @Res() response: ServerResponse): Promise<void> {
    await this.answer(request, response);
  }

  /** `submitVerification`. */
  @Post(':conversationId/verification')
  async submitVerification(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
  ): Promise<void> {
    await this.answer(request, response);
  }

  /** `retryVerification`: the bodyless exact retry of one submission. */
  @Post(':conversationId/verification/:challengeAlias/submissions/:submissionId/retry')
  async retryVerification(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
  ): Promise<void> {
    await this.answer(request, response);
  }

  /** `requestHandoff`. */
  @Post(':conversationId/handoff')
  async requestHandoff(@Req() request: IncomingMessage, @Res() response: ServerResponse): Promise<void> {
    await this.answer(request, response);
  }

  /**
   * One request, one answer.
   *
   * The capture is the transport's: without it this route was not served by the adapter that bounds the
   * entity, so the request cannot be decided in the contract's order and is answered with one bounded
   * 503 rather than by reading the stream here. The path and method are the request's own, so the policy
   * classifies them again instead of trusting the decorator that matched.
   */
  private async answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const captured = conversationWireRequestFor(request);
    if (captured === null) {
      const requestId = randomUUID();
      applyConversationWireHeaders(response, requestId);
      sendConversationTransportError(response, 'temporarily_unavailable', requestId);
      return;
    }

    const answer = await this.policy.handle({
      method: request.method ?? null,
      url: request.url ?? null,
      headers: extractConversationWireHeaders(request.rawHeaders ?? []),
      request: captured,
    });
    writeConversationAnswer(response, captured.requestId, answer);
  }
}

/**
 * Write one policy answer exactly as it was decided.
 *
 * The request id and no-store headers were set when the route was recognised; they are written again
 * here so an answer is complete even if something in between reset them, and every other header comes
 * from the answer itself — one place decides what a caller sees. Nothing is appended to the body and no
 * header is guessed.
 */
export function writeConversationAnswer(
  response: ServerResponse,
  requestId: string,
  answer: ConversationWireAnswer,
): void {
  if (response.writableEnded || response.destroyed) return;
  // A write that fails because the peer disappeared must not become an unhandled 'error'.
  response.once('error', () => {});
  if (response.headersSent) {
    response.end();
    return;
  }
  applyConversationWireHeaders(response, requestId);
  response.statusCode = answer.status;
  for (const [name, value] of Object.entries(answer.headers)) response.setHeader(name, value);
  response.end(answer.body);
}
