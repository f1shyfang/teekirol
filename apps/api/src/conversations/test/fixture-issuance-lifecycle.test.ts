import assert from 'node:assert/strict';
import { test } from 'node:test';

import { VERIFICATION_PROMPT_TEXT, verificationPromptMessageId } from '../fixture-issuance-lifecycle.js';

/**
 * The one fixed prompt of the local issuance lifecycle, on its own.
 *
 * Two properties are structural and are asserted here because no later stage can recover them: the
 * prompt never routes the proof through this conversation, and the message id of one challenge is the
 * same in every process. Nothing else about the pass is claimed by this test.
 */

const CANONICAL_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const INTENT = '4f3d2c1b-0a99-4b88-8776-655443322110';

test('the fixed prompt points at the verification step and never asks for a code in this conversation', () => {
  assert.equal(VERIFICATION_PROMPT_TEXT, 'Use the verification step to continue.');
  // Messages are not the proof path: no copy of it may invite a code, an answer or a reply.
  for (const forbidden of ['reply', 'code', 'send', 'type', 'enter', 'here', 'paste']) {
    assert.equal(
      VERIFICATION_PROMPT_TEXT.toLowerCase().includes(forbidden),
      false,
      `the prompt must not mention ${forbidden}`,
    );
  }
});

test('one challenge yields one deterministic prompt id, and the id carries no binding', () => {
  const id = verificationPromptMessageId(INTENT);

  assert.match(id, CANONICAL_UUID_V4);
  assert.equal(verificationPromptMessageId(INTENT), id, 'a restart derives the same id');
  assert.notEqual(verificationPromptMessageId('6d2a4c3e-1f10-4b22-8333-944455566677'), id);
  assert.equal(id.includes(INTENT), false, 'the id is opaque');
});
