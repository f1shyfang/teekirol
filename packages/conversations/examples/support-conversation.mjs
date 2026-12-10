#!/usr/bin/env node
/**
 * Ordinary caller-managed example for `@teekirol/conversations`.
 *
 * The caller keeps the start key K, the client message ID M, the public
 * challenge alias H read from state and the proof submission ID S. All of them
 * live in this process's memory for one run: nothing is persisted, and the
 * client never retries a request body on its own. An ambiguous write is
 * recovered exactly once by the caller - an ambiguous start repeats K, and an
 * ambiguous message or proof uses only its bodyless retry endpoint.
 *
 *   TEEKIROL_URL=https://partner.example \
 *   TEEKIROL_TOKEN=... \
 *   TEEKIROL_SUBJECT=... \
 *   node examples/support-conversation.mjs
 *
 * TEEKIROL_VERIFY_CODE is optional and only read when the current state exposes
 * an answerable challenge. The example prints public identifiers and statuses
 * only - never message text, the token or a submitted code.
 *
 * This package ships no server, and the example assumes none is running. Point
 * TEEKIROL_URL at the origin of a deployment that actually serves the checked-in
 * contract for your provisioned credentials. Every value used here is synthetic.
 */
import { randomUUID } from 'node:crypto';

import {
  ConversationsClient,
  ConversationsError,
  DEFAULT_LIST_LIMIT,
} from '@teekirol/conversations';

function environment(name) {
  const value = process.env[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${name} must be set in the environment`);
  }
  return value;
}

/**
 * Only an unknown commit is recoverable: the caller cannot know whether the
 * write landed, so it repeats the same identifiers instead of inventing new ones.
 */
function isCommitUnknown(error) {
  return error instanceof ConversationsError && error.commitUnknown;
}

/** Run once; on an unknown commit recover only as the contract documents. */
async function callerManaged(label, run, recover) {
  try {
    return await run();
  } catch (error) {
    if (!isCommitUnknown(error)) {
      throw error;
    }
    console.log(`${label}: commit unknown (${error.code}); recovering once with the retained identifiers`);
    return recover();
  }
}

async function main() {
  const client = new ConversationsClient({
    baseUrl: environment('TEEKIROL_URL'),
    token: environment('TEEKIROL_TOKEN'),
    subject: environment('TEEKIROL_SUBJECT'),
  });

  // Keep K and M in memory before the first request, so a lost 201 or 202 can be
  // repeated with the same identifiers.
  const K = randomUUID();
  const M = randomUUID();
  const text = 'Synthetic example text: my card was declined twice this morning.';

  const started = await callerManaged(
    'startConversation',
    () => client.startConversation({ idempotencyKey: K }),
    () => client.startConversation({ idempotencyKey: K }),
  );
  const conversationId = started.conversationId;
  console.log(`conversation ${conversationId}`);

  const receipt = await callerManaged(
    'sendMessage',
    () => client.sendMessage({ conversationId, clientMessageId: M, text }),
    () => client.retryMessage({ conversationId, clientMessageId: M }),
  );
  console.log(`receipt ${receipt.messageId} ${receipt.status}`);

  // Read state before any protected read: it reports whether this caller may
  // read messages or request an adviser at all.
  let state = await client.getConversation({ conversationId });

  const code = process.env.TEEKIROL_VERIFY_CODE;
  const answerable =
    state.verificationState === 'answerable' && state.challenge !== null
      ? state.challenge.challengeId
      : null;

  if (answerable === null || typeof code !== 'string' || code.length === 0) {
    console.log('proof skipped: no answerable challenge or no supplied code');
  } else {
    // Keep H and S in memory; S is never reused for a different proof.
    const H = answerable;
    const S = randomUUID();
    const verdict = await callerManaged(
      'submitVerification',
      () => client.submitVerification({ conversationId, challengeId: H, submissionId: S, code }),
      () => client.retryVerification({ conversationId, challengeId: H, submissionId: S }),
    );
    console.log(`verification ${verdict.outcome}`);
    // A proof can change authorization, so read state again before protected reads.
    state = await client.getConversation({ conversationId });
  }

  // Bounded metadata only: statuses and presence, never text, code or token.
  console.log(
    `state access=${state.access} verification=${state.verificationState} ` +
      `challenge=${state.challenge === null ? 'none' : 'present'} ` +
      `handoff=${state.handoff === null ? 'none' : state.handoff.status}`,
  );

  if (state.access !== 'verified') {
    // Pending work, or proof/authority is absent: stop here instead of attempting
    // a read or a handoff this caller may not make.
    console.log('pending: protected reads and handoff skipped');
    return;
  }

  const page = await client.listMessages({ conversationId, limit: DEFAULT_LIST_LIMIT });
  console.log(`messages ${page.messages.length}${page.nextCursor === null ? '' : ' (more available)'}`);

  const handoff = await client.requestHandoff({ conversationId });
  console.log(`handoff ${handoff.status}`);
}

await main().catch((error) => {
  if (error instanceof ConversationsError) {
    // Status, code and operation are safe to report; request data is not.
    console.error(`stopped: ${error.operation ?? 'client'} status=${error.status} code=${error.code}`);
    process.exitCode = 1;
    return;
  }
  throw error;
});
