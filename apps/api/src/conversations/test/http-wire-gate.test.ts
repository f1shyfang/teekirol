import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ConciergeStore, ConversationScope } from '@teekirol/db';

import type { ConversationFoundation } from '../foundation.js';
import type { WebContentGate } from '../../guardrails/content-gate.js';
import { extractConversationWireHeaders } from '../http/headers.js';
import type { ConversationWireRequest } from '../http/raw-body.js';
import { ConversationWirePolicy } from '../http/wire-policy.js';
import { conversationFailure, type ConversationFailure } from '../outcomes.js';

/**
 * The two owned gates this policy decides itself, and the one it must not duplicate.
 *
 * These are ordinary positive and refusal cases over the real policy: one captured request in, one
 * typed answer out. Every value is synthetic — made-up identifiers, literal text and a fixed clock —
 * and nothing here sends a request, opens a socket or reads a row: the store, the gate and the
 * services are the policy's own dependencies, supplied as fakes.
 */

const COMPANY = '11111111-1111-4111-8111-111111111111';
const PRINCIPAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OWNER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = '3f0c1a2b-4d5e-4f60-8a71-9b2c3d4e5f60';
const M = '5a1b2c3d-4e5f-4a6b-9c7d-8e9f0a1b2c3d';
const REQUEST_ID = '0f8c9a1b-2c3d-4e5f-8a9b-0c1d2e3f4a5b';
const NOW = new Date('2026-12-17T09:05:00.000Z');

const ALL_SCOPES: readonly ConversationScope[] = [
  'conversations_start',
  'conversations_send',
  'conversations_read',
  'conversations_verify',
];

const ACCESS = {
  companyId: COMPANY,
  principalId: PRINCIPAL,
  endpoint: 'web_chat_fixture',
  kidId: KID,
  scopes: ALL_SCOPES,
  authenticatedAt: NOW,
};

const PRIMARY = {
  companyId: COMPANY,
  principalId: PRINCIPAL,
  endpoint: 'web_chat_fixture',
  scopeCeiling: ALL_SCOPES,
  retiredAt: null,
};

const KID_ROW = {
  kidId: KID,
  companyId: COMPANY,
  principalId: PRINCIPAL,
  endpoint: 'web_chat_fixture',
  scopes: ALL_SCOPES,
  expiresAt: null,
  revokedAt: null,
};

function conversation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    conversationId: C,
    companyId: COMPANY,
    principalId: PRINCIPAL,
    ownerId: OWNER,
    sessionId: 'fixture-session-0001',
    address: 'fixture-address-0001',
    caseId: null,
    admissionCounter: 0n,
    createdAt: new Date('2026-12-17T08:00:00.000Z'),
    retireAt: new Date('2027-01-16T08:00:00.000Z'),
    retiredAt: null,
    ...overrides,
  };
}

function captured(options: {
  readonly bytes?: string;
  readonly contentType?: string | null;
  readonly contentEncoding?: string | null;
}): ConversationWireRequest {
  const bytes = Buffer.from(options.bytes ?? '{}', 'utf8');
  return {
    requestId: REQUEST_ID,
    receivedAt: NOW,
    wireBytes: bytes,
    declaredLength: bytes.length,
    contentType: options.contentType ?? 'application/json',
    contentEncoding: options.contentEncoding ?? null,
  };
}

interface Calls {
  budget: number;
  /** Every `lockGrant` of this policy: the ownership step's, and the audit's own re-lock. */
  grant: number;
  /** Every `lockAccess` of this policy: the ownership step's, and the audit's own re-lock. */
  lock: number;
  audit: number;
  reasons: string[];
}

interface HarnessOptions {
  /** The rows the audit transaction's own re-lock reads; the first lock always reads a live row. */
  readonly auditLock?: Record<string, unknown>;
  readonly handoff?: () => Promise<ConversationFailure | { readonly ok: true }>;
  readonly send?: () => Promise<ConversationFailure | { readonly ok: true }>;
}

function harness(options: HarnessOptions = {}): {
  readonly policy: ConversationWirePolicy;
  readonly calls: Calls;
} {
  const calls: Calls = { budget: 0, grant: 0, lock: 0, audit: 0, reasons: [] };

  const tx = {
    conversationHttp: {
      consumeBudget: async () => {
        calls.budget += 1;
        return {
          kind: 'allowed',
          windowStart: NOW,
          principalRemaining: 59,
          subjectRemaining: 9,
        };
      },
    },
    intake: {
      // The exact principal and kid grant, locked before the budget is spent and again by the audit
      // transaction: the live rows the current seam reads, with no conversation attached.
      lockGrant: async () => {
        calls.grant += 1;
        return { kind: 'locked', principal: PRIMARY, kid: KID_ROW };
      },
      lockAccess: async () => {
        calls.lock += 1;
        // The ownership step reads a live row; only the audit transaction's re-lock may read the
        // overridden one, so the case proves the re-check really ran.
        const row = calls.lock === 1 ? conversation() : (options.auditLock ?? conversation());
        return { kind: 'locked', principal: PRIMARY, kid: KID_ROW, conversation: row, receipt: null, turn: null };
      },
    },
    guard: {},
  };

  const store = {
    transaction: async <T>(_companyId: string, work: (scope: typeof tx) => Promise<T>): Promise<T> =>
      work(tx),
  };

  const contentGate = {
    refuseInboundWithin: async (_scope: unknown, input: { readonly reason: string }) => {
      calls.audit += 1;
      calls.reasons.push(input.reason);
      return 'recorded';
    },
  };

  const foundation = {
    authenticator: {
      authenticate: async () => ({
        ok: true,
        request: {
          access: ACCESS,
          subjectBindings: [{ keyVersion: 'v1', subjectHmac: 'a'.repeat(64), current: true }],
        },
      }),
    },
    proof: {
      submit: async () => conversationFailure('verification_unavailable', 'challenge_unavailable'),
      retry: async () => conversationFailure('verification_unavailable', 'challenge_unavailable'),
    },
    handoff: {
      requestHandoff: options.handoff ?? (async () => conversationFailure('handoff_closed', 'handoff_closed')),
    },
    send: {
      send: options.send ?? (async () => conversationFailure('message_conflict', 'text_conflict')),
      retry: async () => conversationFailure('message_conflict', 'text_conflict'),
    },
  };

  return {
    policy: new ConversationWirePolicy({
      foundation: foundation as unknown as ConversationFoundation,
      store: store as unknown as ConciergeStore,
      contentGate: contentGate as unknown as WebContentGate,
      now: () => NOW,
    }),
    calls,
  };
}

function requestIdAnswer(answer: { status: number; body: string }, expected: number, code: string): void {
  assert.equal(answer.status, expected);
  const envelope = JSON.parse(answer.body) as { error: { code: string; requestId: string } };
  assert.deepEqual(Object.keys(envelope), ['error']);
  assert.equal(envelope.error.code, code);
  assert.equal(envelope.error.requestId, REQUEST_ID);
}

test('a repeated content type is refused at the owned media gate, not read as one value', async () => {
  const { policy, calls } = harness();
  const answer = await policy.handle({
    method: 'POST',
    url: `/v1/conversations/${C}/messages`,
    headers: extractConversationWireHeaders([
      'Content-Type',
      'application/json',
      'Content-Type',
      'application/json',
      'Authorization',
      'Bearer tkc_placeholder.placeholder',
    ]),
    request: captured({ bytes: JSON.stringify({ clientMessageId: M, text: 'Hello.' }) }),
  });

  requestIdAnswer(answer, 415, 'unsupported_media_type');
  // The repetition is refused by the same stage that owns the coding and media decision, and it is
  // audited under that stage's own rule.
  assert.deepEqual(calls.reasons, ['unsupported_encoding']);
  assert.equal(calls.budget, 1);
});

test('a repeated content encoding is refused at the same gate', async () => {
  const { policy, calls } = harness();
  const answer = await policy.handle({
    method: 'POST',
    url: `/v1/conversations/${C}/messages`,
    headers: extractConversationWireHeaders([
      'Content-Type',
      'application/json',
      'Content-Encoding',
      'identity',
      'Content-Encoding',
      'gzip',
    ]),
    request: captured({ bytes: JSON.stringify({ clientMessageId: M, text: 'Hello.' }) }),
  });

  requestIdAnswer(answer, 415, 'unsupported_media_type');
  assert.deepEqual(calls.reasons, ['unsupported_encoding']);
});

test('a send conflict the intake service already audited is not audited a second time', async () => {
  const { policy, calls } = harness();
  const answer = await policy.handle({
    method: 'POST',
    url: `/v1/conversations/${C}/messages`,
    headers: extractConversationWireHeaders(['Content-Type', 'application/json']),
    request: captured({ bytes: JSON.stringify({ clientMessageId: M, text: 'Hello.' }) }),
  });

  requestIdAnswer(answer, 409, 'message_conflict');
  // One decision for one request: the intake service wrote the conflict in the transaction that
  // refused it, so this layer records nothing.
  assert.equal(calls.audit, 0);
});

test('a send refusal the intake service decided and recorded is not recorded twice', async () => {
  // A new message of an already-attached case whose proof no longer stands is refused by the intake
  // in the transaction that refuses it, with the reason this layer would use. The answer travels
  // unchanged and no second decision is written for the same request.
  const { policy, calls } = harness({
    send: async () => conversationFailure('verification_required', 'case_unproven'),
  });
  const answer = await policy.handle({
    method: 'POST',
    url: `/v1/conversations/${C}/messages`,
    headers: extractConversationWireHeaders(['Content-Type', 'application/json']),
    request: captured({ bytes: JSON.stringify({ clientMessageId: M, text: 'Hello.' }) }),
  });

  requestIdAnswer(answer, 403, 'verification_required');
  assert.equal(calls.audit, 0);
});

test('a terminal-challenge send refusal is not recorded twice either', async () => {
  // The intake answers a fresh message on a challenge that is already over with `409
  // verification_unavailable` and its own scoped decision, written under the terminal stage it judged.
  // This layer therefore answers unchanged and records nothing for the same request.
  const { policy, calls } = harness({
    send: async () => conversationFailure('verification_unavailable', 'challenge_expired'),
  });
  const answer = await policy.handle({
    method: 'POST',
    url: `/v1/conversations/${C}/messages`,
    headers: extractConversationWireHeaders(['Content-Type', 'application/json']),
    request: captured({ bytes: JSON.stringify({ clientMessageId: M, text: 'Hello.' }) }),
  });

  requestIdAnswer(answer, 409, 'verification_unavailable');
  assert.equal(calls.audit, 0);
});

test('a refusal after a service transaction is audited under ownership re-acquired here', async () => {
  const { policy, calls } = harness();
  const answer = await policy.handle({
    method: 'POST',
    url: `/v1/conversations/${C}/handoff`,
    headers: extractConversationWireHeaders(['Content-Type', 'application/json']),
    request: captured({}),
  });

  requestIdAnswer(answer, 409, 'handoff_closed');
  // The grant and the conversation lock were each taken twice — once for ownership, once inside the
  // audit — and the budget once.
  assert.equal(calls.grant, 2);
  assert.equal(calls.lock, 2);
  assert.equal(calls.budget, 1);
  assert.deepEqual(calls.reasons, ['authority_missing']);
});

test('a refusal the caller no longer owns is answered as it is now and recorded nowhere', async () => {
  const { policy, calls } = harness({
    auditLock: conversation({ retiredAt: new Date('2026-12-17T09:04:00.000Z') }),
  });
  const answer = await policy.handle({
    method: 'POST',
    url: `/v1/conversations/${C}/handoff`,
    headers: extractConversationWireHeaders(['Content-Type', 'application/json']),
    request: captured({}),
  });

  // The conversation retired between the service's transaction and the audit: the caller has no such
  // resource now, and no decision about it is written.
  requestIdAnswer(answer, 404, 'not_found');
  assert.equal(calls.audit, 0);
  assert.equal(calls.budget, 1);
});
