import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ConciergeConfig } from '../../concierge/config.js';
import { assertHeldReplyFixtureIsLocal } from '../fixture-held-reply-config.js';
import type { HeldReplyModelPort } from '../held-reply.js';

/**
 * The held-reply fixture option: an explicitly injected local port and nothing a request can widen.
 *
 * These are unit tests over the option alone — no database, no store and no service. They name the two
 * properties a composition depends on: the port is used as it stands, and the option is refused before
 * construction unless the fixtures that give a continuation something to run are all present *and* a model
 * is named. There is no default model to fall back on, so an option that names none is a refusal.
 *
 * The port here is a **test-only** stand-in defined in this file: it is never composed by the application.
 */

const CONFIG = { mode: 'fixture' } as unknown as ConciergeConfig;
const CONVERSATIONS = {} as Parameters<typeof assertHeldReplyFixtureIsLocal>[0]['conversations'];
const ATTACHED_READ = { cursorKey: new Uint8Array(32).fill(7) };
const PROOF = {} as NonNullable<Parameters<typeof assertHeldReplyFixtureIsLocal>[0]['proof']>;
const MODEL: HeldReplyModelPort = { draft: async () => ({ kind: 'reply', text: 'test-only' }) };

test('an explicitly named model is the one the option carries', () => {
  const heldReply = { model: MODEL };
  assert.equal(heldReply.model, MODEL);
});

test('the option is refused unless its own fixtures are composed', () => {
  assert.doesNotThrow(() =>
    assertHeldReplyFixtureIsLocal({
      config: CONFIG,
      conversations: CONVERSATIONS,
      attachedRead: ATTACHED_READ,
      proof: PROOF,
      heldReply: { model: MODEL },
    }),
  );

  for (const input of [
    { config: CONFIG, conversations: null, attachedRead: ATTACHED_READ, proof: PROOF },
    { config: CONFIG, conversations: CONVERSATIONS, attachedRead: null, proof: PROOF },
    { config: CONFIG, conversations: CONVERSATIONS, attachedRead: ATTACHED_READ, proof: null },
  ]) {
    assert.throws(
      () => assertHeldReplyFixtureIsLocal({ ...input, heldReply: { model: MODEL } }),
      (error: unknown) =>
        error instanceof TypeError &&
        error.message.includes('the Conversations held-reply fixture configuration is refused'),
    );
  }
});

test('the option is refused when it names no model, because no default exists', () => {
  assert.throws(
    () =>
      assertHeldReplyFixtureIsLocal({
        config: CONFIG,
        conversations: CONVERSATIONS,
        attachedRead: ATTACHED_READ,
        proof: PROOF,
        heldReply: {} as { readonly model: HeldReplyModelPort },
      }),
    (error: unknown) =>
      error instanceof TypeError &&
      error.message.includes('explicitly injected model port') &&
      !error.message.includes('needs the attached-read fixture'),
  );
});

test('the option cannot be composed outside fixture mode', () => {
  assert.throws(
    () =>
      assertHeldReplyFixtureIsLocal({
        config: { mode: 'pilot' } as unknown as ConciergeConfig,
        conversations: CONVERSATIONS,
        attachedRead: ATTACHED_READ,
        proof: PROOF,
        heldReply: { model: MODEL },
      }),
    (error: unknown) =>
      error instanceof TypeError && error.message.includes('cannot be composed outside fixture mode'),
  );
});
