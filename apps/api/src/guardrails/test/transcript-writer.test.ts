import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { buildConciergeReply } from '@teekirol/integrations';
import { GuardDecisionService, createInMemoryGuardStore } from '@teekirol/guardrails';
import {
  GUARD_DETECTOR_RELEASE,
  type GuardPiiHandling,
  type GuardSettingsRevision,
  type OutboundMessage,
} from '@teekirol/shared-types';

import { createWebContentGate } from '../content-gate.js';
import { createTranscriptPublication, WITHHELD_REPLY_TEXT } from '../transcript-writer.js';

/**
 * The transcript writer, driven directly.
 *
 * A saved reply *is* the delivery, so this exercises the writer the message repository uses,
 * against the real guard service and the in-memory store, inside one transaction per
 * publication. It is the reproduction for the reported gap: a safe body with a raw reserved
 * address in `resolutionClaim.summary` was saved and published with a single allow.
 */

const NOW = '2026-03-04T02:15:00.000Z';
const CASE = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const ADDRESS = 'chat-session-01a9bcdefa32';
const KEY = { keyVersion: 'fixture.v1', secret: 'fixture-only-guard-fingerprint-secret-not-for-deployment' };
/** The synthetic reserved-domain address that must never be published or recorded. */
const SENTINEL = 'guest@example.invalid';

const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
const STRICT_COMPANY = '5d4c3b2a-1908-4f7e-8d6c-5b4a39281706';

function revision(companyId: string, emailHandling: GuardPiiHandling): GuardSettingsRevision {
  return {
    contractVersion: '1.0',
    companyId,
    revision: 1,
    publishedAt: NOW,
    publishedBy: { kind: 'operator' },
    previousRevision: null,
    limits: {},
    pii: [
      { direction: 'inbound', piiClass: 'email', handling: 'redact' },
      { direction: 'outbound', piiClass: 'email', handling: emailHandling },
      { direction: 'outbound', piiClass: 'phone', handling: 'redact' },
      { direction: 'outbound', piiClass: 'postal_address', handling: 'redact' },
      { direction: 'outbound', piiClass: 'person_name', handling: 'redact' },
    ],
    detectorRelease: GUARD_DETECTOR_RELEASE,
  };
}

interface Harness {
  readonly store: ReturnType<typeof createInMemoryGuardStore>;
  readonly writer: ReturnType<typeof createTranscriptPublication>;
  readonly saved: OutboundMessage[];
}

function harnessFor(companyId: string, emailHandling: GuardPiiHandling): Harness {
  const store = createInMemoryGuardStore();
  store.seedRevision(revision(companyId, emailHandling));
  const decisions = new GuardDecisionService({
    store: store.unitOfWork,
    clock: { now: () => NOW },
    ids: { next: () => randomUUID() },
  });
  const gate = createWebContentGate({ service: decisions, key: KEY });
  return { store, writer: createTranscriptPublication({ gate }), saved: [] };
}

/** Publish exactly as the message repository does: inside the row's own transaction. */
async function publish(harness: Harness, message: OutboundMessage): Promise<OutboundMessage | null> {
  return harness.store.unitOfWork.transaction(message.companyId, async (scope) => {
    const admitted = await harness.writer.publish(scope, message);
    if (admitted !== null) harness.saved.push(admitted);
    return admitted;
  });
}

function replyFor(companyId: string, summary: string): OutboundMessage {
  return buildConciergeReply({
    companyId,
    caseId: CASE,
    to: { channel: 'web_chat', address: ADDRESS },
    text: 'Your change is booked for Friday at 10:00.',
    claim: { kind: 'next_step', summary },
    createdAt: NOW,
  });
}

test('a raw claim summary is redacted or withheld inside the transcript transaction, never saved', async () => {
  const summary = `We emailed ${SENTINEL} about the change.`;

  // A tenant that masks outbound addresses: the safe body is published unchanged and the
  // summary is published only as its sanitized projection, under its own decision.
  const masking = harnessFor(COMPANY, 'redact');
  const reply = replyFor(COMPANY, summary);
  const admitted = await publish(masking, reply);
  assert.ok(admitted !== null);
  assert.equal(admitted.content.text, 'Your change is booked for Friday at 10:00.');
  assert.equal(admitted.resolutionClaim.kind, 'next_step');
  assert.equal(
    admitted.resolutionClaim.kind === 'next_step' ? admitted.resolutionClaim.summary : null,
    'We emailed [email] about the change.',
  );
  assert.equal(JSON.stringify(admitted).includes(SENTINEL), false, 'nothing raw is published');

  const rows = masking.store.decisions();
  assert.equal(rows.length, 2, 'the body and the summary are decided separately');
  assert.deepEqual(rows.map((row) => row.outcome).sort(), ['allow', 'redact']);
  assert.ok(rows.every((row) => row.messageId === reply.messageId));
  assert.equal(new Set(rows.map((row) => row.logicalRequestId)).size, 2, 'stable per-field ids');
  assert.equal(JSON.stringify(rows).includes(SENTINEL), false, 'nothing raw is recorded');

  // A strict tenant blocks outbound addresses. The reply is withheld, and the only thing
  // published is the platform's fixed copy, which passes its own decisions first.
  const strict = harnessFor(STRICT_COMPANY, 'block');
  const strictReply = replyFor(STRICT_COMPANY, summary);
  const fallback = await publish(strict, strictReply);
  assert.ok(fallback !== null);
  assert.equal(fallback.content.text, WITHHELD_REPLY_TEXT);
  assert.notEqual(fallback.messageId, strictReply.messageId, 'the fallback is its own message');
  assert.equal(JSON.stringify(fallback).includes(SENTINEL), false);
  assert.deepEqual(
    strict.saved.map((message) => message.messageId),
    [fallback.messageId],
    'the refused reply was not saved',
  );

  const strictRows = strict.store.decisions();
  const refusal = strictRows.find((row) => row.outcome === 'block');
  assert.ok(refusal !== undefined, 'the refusal is durable');
  assert.equal(refusal.winningRule, 'pii_email');
  assert.equal(refusal.messageId, strictReply.messageId);
  assert.equal(refusal.stage, 'preparation');
  // The fallback carries its own body and field decisions, so a refused reply cannot be
  // published back under a fallback label.
  assert.ok(
    strictRows.some((row) => row.outcome === 'allow' && row.messageId === fallback.messageId),
  );
  assert.equal(JSON.stringify(strictRows).includes(SENTINEL), false, 'nothing raw is recorded');
});
