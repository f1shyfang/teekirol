import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

/**
 * The scoped refusal audit's own unavailability, on the compiled policy's injected ports.
 *
 * **Not mounted.** Nothing here starts a listener, boots a process, sends a request or opens a
 * database connection: the store, the content gate and the services are the policy's own
 * dependencies, supplied as ordinary fakes, exactly as the compiled policy takes them. The boot and
 * the configuration of the mounted fixture are unchanged and unobserved by this file, and no row of
 * any database is read or written.
 *
 * What it holds is the one answer the contract names for an audit-store failure and cannot otherwise
 * be reached without an inconsistent store. The refusal writer is `refuseInboundWithin`, whose own
 * implementation turns a failed append into its `unavailable` verdict; a policy that received it,
 * and one whose audit transaction threw before that verdict could be built, both owe the same
 * bounded `503 temporarily_unavailable` — never the refusal they could not record, never a partial
 * decision, and never a second write. The same request then answers its ordinary `400` with exactly
 * one decision once the writer records again, so the outage leaves nothing behind.
 *
 * Its one prerequisite is the compiled API — `pnpm build`, and nothing else. Without it the unit is
 * skipped with that reason and claims nothing.
 */
const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const apiRequire = createRequire(join(ROOT, 'apps/api/package.json'));
const POLICY = join(ROOT, 'apps/api/dist/conversations/http/wire-policy.js');
const HEADERS = join(ROOT, 'apps/api/dist/conversations/http/headers.js');
const PREREQUISITE =
  existsSync(POLICY) && existsSync(HEADERS) ? null : 'the compiled API is absent: run pnpm build';
const OPTIONS = PREREQUISITE === null ? {} : { skip: PREREQUISITE };
const { ConversationWirePolicy } = PREREQUISITE === null ? apiRequire(POLICY) : {};
const { extractConversationWireHeaders } = PREREQUISITE === null ? apiRequire(HEADERS) : {};

/** Synthetic identifiers of one owned request: no person, tenant or credential is represented. */
const COMPANY = '11111111-1111-4111-8111-111111111111';
const PRINCIPAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OWNER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = '3f0c1a2b-4d5e-4f60-8a71-9b2c3d4e5f60';
const REQUEST_ID = '0f8c9a1b-2c3d-4e5f-8a9b-0c1d2e3f4a5b';
const NOW = new Date('2026-12-17T09:05:00.000Z');

const ALL_SCOPES = [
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

const CONVERSATION = {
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
};

/** The malformed entity of an owned send: a body the shape stage refuses without any service. */
const MALFORMED = Buffer.from('{"text":', 'utf8');

const CALLED = 'a dispatched service';

/**
 * One owned request through the compiled policy, with the refusal writer chosen by `writer`.
 *
 * `budget` and `audit` count the two writes the policy itself makes — the one scoped budget spend of
 * ownership and the one decision of the audit — and every composed service throws if it is reached,
 * so a refusal this file audits can be shown to have dispatched nothing at all.
 */
function policy(writer) {
  const calls = { budget: 0, grant: 0, lock: 0, audit: 0, reasons: [] };

  const tx = {
    conversationHttp: {
      consumeBudget: async () => {
        calls.budget += 1;
        return { kind: 'allowed', windowStart: NOW, principalRemaining: 59, subjectRemaining: 9 };
      },
    },
    intake: {
      lockGrant: async () => {
        calls.grant += 1;
        return { kind: 'locked', principal: PRIMARY, kid: KID_ROW };
      },
      lockAccess: async () => {
        calls.lock += 1;
        return {
          kind: 'locked',
          principal: PRIMARY,
          kid: KID_ROW,
          conversation: CONVERSATION,
          receipt: null,
          turn: null,
        };
      },
    },
    guard: {},
  };

  const store = {
    transaction: async (_companyId, work) => {
      if (writer === 'throws' && calls.lock > 0) throw new Error('the audit transaction failed');
      return await work(tx);
    },
  };

  const contentGate = {
    refuseInboundWithin: async (_scope, input) => {
      calls.audit += 1;
      calls.reasons.push(input.reason);
      return writer === 'unavailable' ? 'unavailable' : 'recorded';
    },
  };

  const dispatched = async () => {
    throw new Error(CALLED);
  };

  return {
    calls,
    wire: new ConversationWirePolicy({
      foundation: {
        authenticator: {
          authenticate: async () => ({
            ok: true,
            request: {
              access: ACCESS,
              subjectBindings: [{ keyVersion: 'v1', subjectHmac: 'a'.repeat(64), current: true }],
            },
          }),
        },
        start: { start: dispatched },
        send: { send: dispatched, retry: dispatched },
        read: { readState: dispatched, readMessages: dispatched },
        proof: { submit: dispatched, retry: dispatched },
        handoff: { requestHandoff: dispatched },
      },
      store,
      contentGate,
      now: () => NOW,
    }),
  };
}

/** Answer the one owned send whose entity is malformed, so the shape stage is what refuses it. */
async function answer(wire) {
  return await wire.handle({
    method: 'POST',
    url: `/v1/conversations/${C}/messages`,
    headers: extractConversationWireHeaders([
      'Content-Type',
      'application/json',
      'Authorization',
      'Bearer tkc_placeholder.placeholder',
      'X-Teekirol-Subject',
      'synthetic-audit-subject-0001',
    ]),
    request: {
      requestId: REQUEST_ID,
      receivedAt: NOW,
      wireBytes: MALFORMED,
      declaredLength: MALFORMED.length,
      contentType: 'application/json',
      contentEncoding: null,
    },
  });
}

/** The transport facts every answer of this surface carries, whatever its status. */
function transportFacts(result) {
  const headers = Object.fromEntries(
    Object.entries(result.headers).map(([name, value]) => [name.toLowerCase(), value]),
  );
  assert.equal(headers['x-request-id'], REQUEST_ID);
  assert.equal(headers['cache-control'], 'no-store');
  assert.match(headers['content-type'], /^application\/json/u);
  assert.deepEqual(Object.keys(JSON.parse(result.body)), ['error']);
  return { headers, envelope: JSON.parse(result.body) };
}

test('an owned malformed send is answered its 400 and records exactly one refusal decision', OPTIONS, async () => {
  const { calls, wire } = policy('records');
  const result = await answer(wire);

  assert.equal(result.status, 400);
  const { headers, envelope } = transportFacts(result);
  assert.deepEqual(Object.keys(envelope.error), ['code', 'requestId']);
  assert.equal(envelope.error.code, 'invalid_request');
  assert.equal(envelope.error.requestId, REQUEST_ID);
  assert.equal(headers['retry-after'], undefined);
  // One budget spend of ownership, one decision of the audit, and nothing composed was reached.
  assert.equal(calls.budget, 1);
  assert.equal(calls.audit, 1);
  assert.deepEqual(calls.reasons, ['invalid_request_shape']);
});

test('an audit writer that cannot record the refusal answers the bounded 503 and invents no decision', OPTIONS, async () => {
  const { calls, wire } = policy('unavailable');
  const result = await answer(wire);

  // The refusal the surface could not record is not given: the answer is the contract's own wait.
  assert.equal(result.status, 503);
  const { headers, envelope } = transportFacts(result);
  assert.deepEqual(Object.keys(envelope.error), ['code', 'requestId']);
  assert.equal(envelope.error.code, 'temporarily_unavailable');
  assert.equal(envelope.error.requestId, REQUEST_ID);
  assert.equal(headers['retry-after'], '1');
  // The writer was attempted once and claimed nothing, no composed service ran, and the request's
  // one budget spend and two locks are the whole of what it did.
  assert.equal(calls.audit, 1);
  assert.equal(calls.budget, 1);
  assert.equal(calls.grant, 2);
  assert.equal(calls.lock, 2);
});

test('an audit transaction that throws answers the same bounded 503', OPTIONS, async () => {
  const { calls, wire } = policy('throws');
  const result = await answer(wire);

  assert.equal(result.status, 503);
  const { headers, envelope } = transportFacts(result);
  assert.equal(envelope.error.code, 'temporarily_unavailable');
  assert.equal(envelope.error.requestId, REQUEST_ID);
  assert.equal(headers['retry-after'], '1');
  // The failed transaction recorded nothing, so no decision is claimed for this refusal.
  assert.equal(calls.audit, 0);
  assert.equal(calls.budget, 1);
});

test('the same request records its one decision again once the writer is back', OPTIONS, async () => {
  const outage = policy('unavailable');
  const refused = await answer(outage.wire);
  assert.equal(refused.status, 503);

  const restored = policy('records');
  const result = await answer(restored.wire);

  assert.equal(result.status, 400);
  assert.equal(JSON.parse(result.body).error.code, 'invalid_request');
  assert.equal(restored.calls.audit, 1);
  assert.deepEqual(restored.calls.reasons, ['invalid_request_shape']);
});
