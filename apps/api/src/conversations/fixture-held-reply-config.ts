/**
 * The explicit, programmatic held-turn reply fixture of the Conversations foundation.
 *
 * A held turn's final reply needs one thing no other stage supplies: the model that drafts it. This option
 * is that model, and it is deliberately the smallest possible one:
 *
 *  * it is a programmatic choice, never an environment variable of the running pilot, so nothing about a
 *    reply starts outside a caller that asked for it;
 *  * it is local-only. A port is a function of one already-proved view — no store, no scope, no gateway,
 *    no route and no credential — and the option carries no address, key or token that could reach a
 *    provider this composition does not own. The real local assistant may be named instead of a port, and
 *    then the composition builds the adapter over its own signed loopback client: an option never supplies
 *    a URL. The legacy Assistant gateway and every external provider stay outside it;
 *  * it carries **no default**. A composition that asks for the held reply without naming a model is
 *    refused before anything is constructed, so this option can never answer with canned copy and no
 *    continuation is ever drafted by a placeholder worker: an absent option leaves every candidate queued;
 *  * it is only meaningful beside the fixtures that give it something to run: a prepared challenge, a
 *    settled proof slot and the attached-case read authority whose projection re-checks the stored text
 *    and the case summary.
 *
 * A composition that passes no held-reply option composes no reply at all: the continuation pass
 * authorizes each candidate and leaves it queued, exactly as it did before this option existed.
 */
import { CONCIERGE_MODE, isLoopbackUrl, type ConciergeConfig } from '../concierge/config.js';
import type { ConversationFixtureConfig } from './config.js';
import type { ConversationAttachedReadFixtureConfig } from './fixture-attached-read-config.js';
import type { ConversationProofFixtureConfig } from './fixture-proof-config.js';
import type { HeldReplyModelPort } from './held-reply.js';

/**
 * The real local assistant, as the held-reply option names it.
 *
 * It carries exactly one thing: the private company scope the adapter signs. That scope is deliberately
 * *not* a field of `HeldTurnView` — a view names a conversation and its message, never a tenant — so it
 * travels beside the view as the adapter's own argument and is validated against the composition's own
 * bound company before anything is constructed.
 */
export interface ConversationHeldReplyAssistantConfig {
  /** The private company scope of the signed read-only request: the composition's own company. */
  readonly companyId: string;
}

/**
 * The held-reply option: the model this composition drafts with, and nothing else.
 *
 * The guarded writer, the projection port and the trusted directory are the composition's own and are not
 * configurable here: a fixture may choose *how* a reply is drafted, never what publishes it or which rows
 * the authority is proved against.
 */
export interface ConversationHeldReplyFixtureConfig {
  /**
   * The model port, named explicitly by the caller that opts in.
   *
   * There is no default: this module ships no model, no canned reply and no placeholder worker, so an
   * option that does not name a port is a refusal rather than a fixed answer. A supplied port is still
   * handed only a proved view: it has no access to a store, a scope or a credential, so a fixture cannot
   * widen what a draft may see by supplying its own model — and nothing it returns can name a claim, so a
   * model that asserts a change or a transfer is refused by the guard, not published.
   */
  readonly model?: HeldReplyModelPort | null;
  /**
   * The real local assistant adapter, as an alternative to supplying a port.
   *
   * Exactly one of `model` and `assistant` is named. The adapter is built by the composition over its own
   * signed loopback client and the scope below; it is not an address, a key or a token a fixture chooses.
   */
  readonly assistant?: ConversationHeldReplyAssistantConfig | null;
}

export interface HeldReplyFixtureGateInput {
  readonly config: ConciergeConfig;
  readonly conversations: ConversationFixtureConfig | null;
  readonly attachedRead: ConversationAttachedReadFixtureConfig | null;
  readonly proof: ConversationProofFixtureConfig | null;
  readonly heldReply: ConversationHeldReplyFixtureConfig;
}

/**
 * The held reply is refused before anything is constructed unless its dependencies are the ones it needs.
 *
 * The checks are configuration-only: no row is read, no client is created, no model is called and no route
 * is mounted.
 */
export function assertHeldReplyFixtureIsLocal(input: HeldReplyFixtureGateInput): void {
  const issues: string[] = [];
  if (input.conversations === null) {
    issues.push(
      'the held reply needs the Conversations foundation: a held turn is the admitted inbound of an issued challenge',
    );
  }
  if (input.proof === null) {
    issues.push(
      'the held reply needs the proof fixture: a continuation exists only once a challenge can be settled',
    );
  }
  if (input.attachedRead === null) {
    issues.push(
      'the held reply needs the attached-read fixture: the held text and the case summary are projected by its own re-check',
    );
  }
  const model = input.heldReply.model ?? null;
  const assistant = input.heldReply.assistant ?? null;
  if (model === null && assistant === null) {
    issues.push(
      'the held reply needs an explicitly injected model port: this composition ships no default model and no canned reply',
    );
  }
  if (model !== null && assistant !== null) {
    issues.push(
      'the held reply names two models: supply an explicit model port or the real local assistant adapter, never both',
    );
  }
  if (assistant !== null) {
    // The adapter signs a request the service accepts only under a bound tenant, so the scope it names
    // is the composition's own company and the endpoint it reaches is a loopback listener. Neither is
    // relaxed here: an adapter pointed anywhere else is a refusal, not a fallback.
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(assistant.companyId)
    ) {
      issues.push(
        'the local assistant adapter needs the private company scope it signs as an exact lower-case company id',
      );
    } else if (input.conversations !== null && assistant.companyId !== input.conversations.companyId) {
      issues.push(
        "the local assistant adapter must sign this composition's own company scope and no other",
      );
    }
    if (!isLoopbackUrl(input.config.ai.baseUrl)) {
      issues.push(
        'the local assistant adapter is a loopback fixture only: the AI service URL must be a loopback listener',
      );
    }
    if (input.config.ai.signingSecret === null) {
      issues.push(
        'the local assistant adapter needs the request-binding secret: a held reply is only accepted under a signed tenant scope',
      );
    }
  }
  if (input.config.mode !== CONCIERGE_MODE) {
    issues.push('the held reply is a local fixture only: it cannot be composed outside fixture mode');
  }
  if (issues.length > 0) {
    throw new TypeError(
      `the Conversations held-reply fixture configuration is refused:\n- ${[...new Set(issues)].join('\n- ')}`,
    );
  }
}
