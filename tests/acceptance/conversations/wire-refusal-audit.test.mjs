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
 * decision, and never a second write. The same policy, on the same fake store, then answers the same
 * request's ordinary `400` — with one fresh request id as its only difference — and records exactly
 * that request's one decision, so the outage leaves nothing behind and the restoration is attributed
 * to the request that earned it.
 *
 * What no approved control can stage is that outage on the mounted surface itself: nothing supported
 * makes the fixture's real store refuse a refusal append without DDL, a permission change, a bypass
 * or a corrupted fixture, and all four are excluded. That half is therefore unproven here, and the
 * independent SQL readings of the audit rows and of admission belong to ordinary mounted responses
 * only — an answer these injected ports never produce.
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
const M = '5a4b3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d';
const REQUEST_ID = '0f8c9a1b-2c3d-4e5f-8a9b-0c1d2e3f4a5b';
const RESTORED_REQUEST_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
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

/**
 * The harmless entity of an owned send: a trusted DTO whose `text` is simply absent.
 *
 * It needs no proof, no credential of its own and no committed state — the shape stage refuses it
 * before any service, so it is exactly the traffic a refusal decision is written for.
 */
const MISSING_TEXT = Buffer.from(JSON.stringify({ clientMessageId: M }), 'utf8');

const CALLED = 'a dispatched service';

/**
 * The one scoped refusal writer these ports are built with, and the decisions it has recorded.
 *
 * It stands where the compiled policy's content gate does: the policy hands it the tenant, the
 * conversation's session or the principal scope, the request's own opaque reference and the reason,
 * and it records that decision or reports that it could not. `mode` is its whole state, so an outage
 * and the restoration that follows are the same writer on the same store, and `failures` counts the
 * attempts it refused so a restored request can never be read as the outage's own record.
 */
function createWriter(mode = 'records') {
  return {
    mode,
    decisions: [],
    failures: 0,
    async decide(_guard, input) {
      if (this.mode === 'unavailable') {
        this.failures += 1;
        return 'unavailable';
      }
      this.decisions.push({
        companyId: input.companyId,
        sessionId: input.sessionId ?? null,
        caseId: input.caseId ?? null,
        submissionRef: input.submissionRef,
        reason: input.reason,
      });
      return 'recorded';
    },
  };
}

/**
 * One owned request through the compiled policy, over one stable store and the caller's writer.
 *
 * `budget` and `audit` count the two writes the policy itself makes — the one scoped budget spend of
 * ownership and the one decision of the audit — and every composed service increments `dispatched`
 * and throws, so a refusal this file audits can be shown to have admitted nothing at all.
 */
function policy(writer) {
  const calls = { budget: 0, grant: 0, lock: 0, audit: 0, dispatched: 0, reasons: [] };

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
      if (writer.mode === 'throws' && calls.lock > 0) throw new Error('the audit transaction failed');
      return await work(tx);
    },
  };

  const contentGate = {
    refuseInboundWithin: async (guard, input) => {
      calls.audit += 1;
      calls.reasons.push(input.reason);
      return await writer.decide(guard, input);
    },
  };

  const dispatched = async () => {
    calls.dispatched += 1;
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

/** Answer the one owned send whose entity names no text, so the shape stage is what refuses it. */
async function answer(wire, requestId = REQUEST_ID) {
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
      requestId,
      receivedAt: NOW,
      wireBytes: MISSING_TEXT,
      declaredLength: MISSING_TEXT.length,
      contentType: 'application/json',
      contentEncoding: null,
    },
  });
}

/** The transport facts every answer of this surface carries, whatever its status. */
function transportFacts(result, requestId = REQUEST_ID) {
  const headers = Object.fromEntries(
    Object.entries(result.headers).map(([name, value]) => [name.toLowerCase(), value]),
  );
  assert.equal(headers['x-request-id'], requestId);
  assert.equal(headers['cache-control'], 'no-store');
  assert.match(headers['content-type'], /^application\/json/u);
  assert.deepEqual(Object.keys(JSON.parse(result.body)), ['error']);
  return { headers, envelope: JSON.parse(result.body) };
}

test('an owned send whose trusted DTO names no text is answered its 400 and records one refusal decision', OPTIONS, async () => {
  const writer = createWriter();
  const { calls, wire } = policy(writer);
  const result = await answer(wire);

  assert.equal(result.status, 400);
  const { headers, envelope } = transportFacts(result);
  assert.deepEqual(Object.keys(envelope.error), ['code', 'requestId']);
  assert.equal(envelope.error.code, 'invalid_request');
  assert.equal(envelope.error.requestId, REQUEST_ID);
  assert.equal(headers['retry-after'], undefined);
  // One budget spend of ownership, one decision of the audit, one recorded decision, and nothing
  // composed was reached.
  assert.equal(calls.budget, 1);
  assert.equal(calls.audit, 1);
  assert.equal(calls.dispatched, 0);
  assert.deepEqual(calls.reasons, ['invalid_request_shape']);
  assert.deepEqual(writer.decisions.map((decision) => decision.submissionRef), [REQUEST_ID]);
});

test('an audit writer that cannot record the refusal answers the bounded 503 and invents no decision', OPTIONS, async () => {
  const writer = createWriter('unavailable');
  const { calls, wire } = policy(writer);
  const result = await answer(wire);

  // The refusal the surface could not record is not given: the answer is the contract's own wait.
  assert.equal(result.status, 503);
  const { headers, envelope } = transportFacts(result);
  assert.deepEqual(Object.keys(envelope.error), ['code', 'requestId']);
  assert.equal(envelope.error.code, 'temporarily_unavailable');
  assert.equal(envelope.error.requestId, REQUEST_ID);
  assert.equal(headers['retry-after'], '1');
  // The writer was attempted once and recorded nothing, no composed service ran, and the request's
  // one budget spend and two locks are the whole of what it did.
  assert.deepEqual(writer.decisions, []);
  assert.equal(calls.dispatched, 0);
  assert.equal(calls.audit, 1);
  assert.equal(calls.budget, 1);
  assert.equal(calls.grant, 2);
  assert.equal(calls.lock, 2);
});

test('an audit transaction that throws answers the same bounded 503', OPTIONS, async () => {
  const writer = createWriter('throws');
  const { calls, wire } = policy(writer);
  const result = await answer(wire);

  assert.equal(result.status, 503);
  const { headers, envelope } = transportFacts(result);
  assert.equal(envelope.error.code, 'temporarily_unavailable');
  assert.equal(envelope.error.requestId, REQUEST_ID);
  assert.equal(headers['retry-after'], '1');
  // The failed transaction recorded nothing, so no decision is claimed for this refusal.
  assert.deepEqual(writer.decisions, []);
  assert.equal(calls.audit, 0);
  assert.equal(calls.budget, 1);
  assert.equal(calls.dispatched, 0);
});

test('one policy answers the outage and then records exactly the restored request\'s decision', OPTIONS, async () => {
  // One policy, one store and one writer: the restored request differs from the refused one in the
  // request id the contract makes each request's own opaque reference, and in nothing else.
  const writer = createWriter('unavailable');
  const { calls, wire } = policy(writer);

  const refused = await answer(wire);
  assert.equal(refused.status, 503);
  const refusedFacts = transportFacts(refused);
  // The whole inner object, not just its code: the envelope names this request and no other, and the
  // id it names is the one the header already carried.
  assert.deepEqual(refusedFacts.envelope.error, {
    code: 'temporarily_unavailable',
    requestId: refusedFacts.headers['x-request-id'],
  });
  assert.equal(refusedFacts.headers['retry-after'], '1');
  // The failed attempt recorded no decision and dispatched no admission: an answer that was never
  // given claims nothing, and nothing was admitted beside it.
  assert.deepEqual(writer.decisions, []);
  assert.equal(writer.failures, 1);
  assert.equal(calls.dispatched, 0);

  writer.mode = 'records';
  const result = await answer(wire, RESTORED_REQUEST_ID);

  assert.equal(result.status, 400);
  const { headers, envelope } = transportFacts(result, RESTORED_REQUEST_ID);
  // The same whole inner object as the outage pair, with this request's own code: the restored answer
  // names the restored request and no other, and names it by the header's own id.
  assert.deepEqual(envelope.error, {
    code: 'invalid_request',
    requestId: headers['x-request-id'],
  });
  // The restored refusal is the ordinary shape answer: no wait beside it, unlike the 503 pair.
  assert.equal(headers['retry-after'], undefined);
  // Exactly one decision, and it is the restored request's own: the tenant, the conversation's
  // session, no case, that request's reference and the one rule it was refused under.
  assert.deepEqual(writer.decisions, [
    {
      companyId: COMPANY,
      sessionId: CONVERSATION.sessionId,
      caseId: null,
      submissionRef: RESTORED_REQUEST_ID,
      reason: 'invalid_request_shape',
    },
  ]);
  assert.equal(writer.failures, 1);
  assert.equal(calls.dispatched, 0);
});
