/**
 * The explicit, programmatic held-turn reply fixture of the Conversations foundation.
 *
 * A held turn's final reply needs one thing no other stage supplies: the model that drafts it. This option
 * is that model, and it is deliberately the smallest possible one:
 *
 *  * it is a programmatic port, never an environment variable of the running pilot and never a URL, so
 *    nothing about a reply starts outside a caller that asked for it;
 *  * it is local-only. The port is a function of one already-proved view — no store, no scope, no gateway,
 *    no route and no credential — and the option carries no address, key or token that could reach a
 *    provider this composition does not own. The legacy Assistant gateway and every external provider stay
 *    outside it;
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
import { CONCIERGE_MODE, type ConciergeConfig } from '../concierge/config.js';
import type { ConversationFixtureConfig } from './config.js';
import type { ConversationAttachedReadFixtureConfig } from './fixture-attached-read-config.js';
import type { ConversationProofFixtureConfig } from './fixture-proof-config.js';
import type { HeldReplyModelPort } from './held-reply.js';

/**
 * The held-reply option: the model port this composition drafts with, and nothing else.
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
  readonly model: HeldReplyModelPort;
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
  if (input.heldReply.model === undefined || input.heldReply.model === null) {
    issues.push(
      'the held reply needs an explicitly injected model port: this composition ships no default model and no canned reply',
    );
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
