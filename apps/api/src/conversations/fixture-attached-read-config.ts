/**
 * The explicit, programmatic attached-read fixture of the Conversations foundation.
 *
 * The read of an attached case needs one thing no other stage needs: its own key material for the
 * opaque page cursor. This option is that key, and it is deliberately the smallest possible one:
 *
 *  * it is a programmatic value, never an environment variable of the running pilot, so nothing about
 *    an attached read starts outside a caller that asked for it;
 *  * it is **32 independent bytes**, the exact length AES-256-GCM takes, and it is refused unless it
 *    really is that length — a short key is not stretched and a long one is not truncated;
 *  * it is independent of every other secret this composition holds. It is compared with the
 *    composition's Guardrails fingerprint secret and with the credential and subject keyrings, and a
 *    key that repeats any of them is refused: a cursor key must never be a credential in disguise;
 *  * it is not derived from a conversation, a subject, a case or a request, so a cursor's bytes say
 *    nothing about the rows it points into.
 *
 * A composition that passes no attached-read option composes no attached read at all: the pre-case
 * reads answer exactly as before, and a conversation with a case stops at
 * `requires_case_authorization`.
 */
import type { GuardFingerprintKey } from '@teekirol/guardrails';

import type { ConciergeConfig } from '../concierge/config.js';
import type { ConversationFixtureConfig } from './config.js';
import { keyringSecret } from './keyring.js';
import {
  TRANSCRIPT_CURSOR_KEY_BYTES,
  isTranscriptCursorKey,
} from './cursor.js';

/** The attached-read option: one independent 32-byte cursor key and nothing else a request can widen. */
export interface ConversationAttachedReadFixtureConfig {
  /** Exactly 32 independent bytes. Never derived from a credential, a subject or a guard key. */
  readonly cursorKey: Uint8Array;
}

export interface AttachedReadFixtureGateInput {
  readonly config: ConciergeConfig;
  readonly conversations: ConversationFixtureConfig;
  readonly attachedRead: ConversationAttachedReadFixtureConfig;
  /** The composition's Guardrails fingerprint key: the cursor key must not repeat it. */
  readonly witnessKey?: GuardFingerprintKey;
}

/** The domain-separated text of one key, for the independence comparison only. */
function keyText(key: Uint8Array): string {
  return Buffer.from(key).toString('base64url');
}

/**
 * The attached read is refused before anything is constructed unless its key is the independent
 * material this option claims to carry.
 *
 * The checks are configuration-only: no row is read, no client is created and no route is mounted.
 */
export function assertAttachedReadFixtureIsLocal(input: AttachedReadFixtureGateInput): void {
  const issues: string[] = [];
  const key = input.attachedRead.cursorKey;

  if (!isTranscriptCursorKey(key)) {
    issues.push(
      `the cursor key must be exactly ${TRANSCRIPT_CURSOR_KEY_BYTES} independent bytes: it is the key of an authenticated cipher, not a passphrase`,
    );
  } else {
    // A key of one repeated byte is not key material anyone generated.
    if (new Set(key).size === 1) issues.push('the cursor key must not be a single repeated byte');

    const witness = input.witnessKey;
    if (witness !== undefined && keyText(key) === witness.secret) {
      issues.push('the cursor key must be independent of the Guardrails fingerprint key');
    }
    for (const keyring of [input.conversations.credentialKeys, input.conversations.subjectKeys]) {
      for (const version of keyring.versions) {
        const secret = keyringSecret(keyring, version);
        if (secret !== null && keyText(key) === keyText(secret)) {
          issues.push(
            'the cursor key must be independent of every credential and subject key version',
          );
        }
      }
    }
  }

  if (issues.length > 0) {
    throw new TypeError(
      `the Conversations attached-read fixture configuration is refused:\n- ${[...new Set(issues)].join('\n- ')}`,
    );
  }
}
