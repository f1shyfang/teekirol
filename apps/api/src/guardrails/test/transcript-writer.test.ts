import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { buildConciergeReply } from '@teekirol/integrations';
import {
  GuardDecisionService,
  createInMemoryGuardStore,
  outboundProjectionFields,
} from '@teekirol/guardrails';
import {
  GUARD_DETECTOR_RELEASE,
  type GuardPiiHandling,
  type GuardSettingsRevision,
  type OutboundMessage,
  type OutboundProducer,
} from '@teekirol/shared-types';

import { createWebContentGate } from '../content-gate.js';
import {
  createTranscriptPublication,
  storedProducer,
  WITHHELD_REPLY_TEXT,
} from '../transcript-writer.js';

/**
 * The transcript writer, driven directly.
 *
 * A saved reply *is* the delivery, so this exercises the writer the message repository uses,
 * against the real guard service and the in-memory store, inside one transaction per
 * publication. It is the reproduction for the reported gap: a safe body with a raw reserved
 * address in `resolutionClaim.summary` was saved and published with a single allow.
 *
 * Its other invariant is exactness on the way out. The body and every part of the claim are one
 * preparation, stored together in the outbox projection the decision writes; the saved reply is
 * reconstructed from the decided body and those stored values only. A decision that stored no
 * projection therefore publishes nothing, and the raw text in hand is never a substitute.
 */

const NOW = '2026-03-04T02:15:00.000Z';
const CASE = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const ADDRESS = 'chat-session-01a9bcdefa32';
const KEY = { keyVersion: 'fixture.v1', secret: 'fixture-only-guard-fingerprint-secret-not-for-deployment' };
/** The synthetic reserved-domain address that must never be published or recorded. */
const SENTINEL = 'guest@example.invalid';

const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
const STRICT_COMPANY = '5d4c3b2a-1908-4f7e-8d6c-5b4a39281706';

const BODY = 'Your change is booked for Friday at 10:00.';

function revision(
  companyId: string,
  emailHandling: GuardPiiHandling,
  revisionNumber = 1,
): GuardSettingsRevision {
  return {
    contractVersion: '1.0',
    companyId,
    revision: revisionNumber,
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
  readonly service: GuardDecisionService;
  readonly writer: ReturnType<typeof createTranscriptPublication>;
  readonly saved: OutboundMessage[];
}

function harnessFor(companyId: string, emailHandling: GuardPiiHandling): Harness {
  const store = createInMemoryGuardStore();
  store.seedRevision(revision(companyId, emailHandling));
  const service = new GuardDecisionService({
    store: store.unitOfWork,
    clock: { now: () => NOW },
    ids: { next: () => randomUUID() },
  });
  const gate = createWebContentGate({ service, key: KEY });
  return { store, service, writer: createTranscriptPublication({ gate }), saved: [] };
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
    text: BODY,
    claim: { kind: 'next_step', summary },
    createdAt: NOW,
  });
}

/** The claim summary of a saved reply, whichever claim it carries. */
function summaryOf(message: OutboundMessage): string | null {
  return message.resolutionClaim.kind === 'next_step' ? message.resolutionClaim.summary : null;
}

/**
 * The audited slot one reply's preparation is recorded at: scope only, never its text.
 *
 * The writer names the slot from the company, its own transcript scope and the reply id, so a
 * test that has to present an earlier, projection-less decision at the same slot derives it the
 * same way.
 */
function replySlot(companyId: string, messageId: string): string {
  const hex = createHash('sha256')
    .update(['web-chat-reply', companyId, 'transcript', messageId].join('\u001f'))
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

test('a raw claim summary is redacted or withheld inside the transcript transaction, never saved', async () => {
  const summary = `We emailed ${SENTINEL} about the change.`;

  // A tenant that masks outbound addresses: the safe body is published unchanged and the
  // summary is published only as its sanitized projection, under the same decision.
  const masking = harnessFor(COMPANY, 'redact');
  const reply = replyFor(COMPANY, summary);
  const admitted = await publish(masking, reply);
  assert.ok(admitted !== null);
  assert.equal(admitted.content.text, BODY);
  assert.equal(admitted.resolutionClaim.kind, 'next_step');
  assert.equal(summaryOf(admitted), 'We emailed [email] about the change.');
  assert.equal(JSON.stringify(admitted).includes(SENTINEL), false, 'nothing raw is published');

  const rows = masking.store.decisions();
  // The body and every part of the claim are one preparation, so one decision covers the reply.
  assert.equal(rows.length, 1, 'the body and the claim are decided together');
  const [decided] = rows;
  assert.ok(decided !== undefined);
  assert.equal(decided.outcome, 'redact');
  assert.equal(decided.messageId, reply.messageId);
  assert.equal(decided.stage, 'preparation');
  assert.equal(decided.logicalRequestId, replySlot(COMPANY, reply.messageId));
  assert.equal(JSON.stringify(rows).includes(SENTINEL), false, 'nothing raw is recorded');

  // The decision wrote its outbox projection with the decided value of every claim part, so the
  // saved row is that projection and not the text in hand.
  const intents = masking.store.intents();
  assert.equal(intents.length, 1, 'the reply claims exactly one send intent');
  const [intent] = intents;
  assert.ok(intent !== undefined);
  assert.equal(intent.decisionId, decided.decisionId, 'the intent and the decision commit together');
  assert.equal(intent.fields.text, BODY);
  assert.deepEqual(intent.fields.values, {
    'resolutionClaim.kind': 'next_step',
    'resolutionClaim.summary': 'We emailed [email] about the change.',
  });
  assert.equal(JSON.stringify(intents).includes(SENTINEL), false, 'nothing raw is recorded');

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
  // The fallback carries its own body and claim decisions, so a refused reply cannot be
  // published back under a fallback label.
  assert.ok(
    strictRows.some((row) => row.outcome === 'allow' && row.messageId === fallback.messageId),
  );
  assert.equal(JSON.stringify(strictRows).includes(SENTINEL), false, 'nothing raw is recorded');
});

test('an unchanged reply replays its recorded preparation and publishes the stored projection', async () => {
  const harnessed = harnessFor(COMPANY, 'redact');
  const reply = replyFor(COMPANY, 'Moved to Thursday.');

  const first = await publish(harnessed, reply);
  const second = await publish(harnessed, reply);
  assert.ok(first !== null);
  assert.ok(second !== null);
  // Stable replay: the same reply publishes the same body and claim, and appends nothing.
  assert.deepEqual(second, first);
  assert.equal(harnessed.store.decisions().length, 1, 'the preparation is recorded once');
  assert.equal(harnessed.store.intents().length, 1, 'and claims one send intent');
  assert.equal(summaryOf(second), 'Moved to Thursday.');

  // The values published came from the stored projection, not from a second resolution.
  assert.deepEqual(harnessed.store.intents()[0]?.fields.values, {
    'resolutionClaim.kind': 'next_step',
    'resolutionClaim.summary': 'Moved to Thursday.',
  });
});

test('a changed claim part is a linked refusal, never a second decision behind the recorded one', async () => {
  const harnessed = harnessFor(COMPANY, 'redact');
  const reply = replyFor(COMPANY, 'Moved to Thursday.');

  const first = await publish(harnessed, reply);
  assert.ok(first !== null);

  // The same reply id, with one claim part changed: the preparation it would need is not the
  // one recorded for this slot.
  const changed = await publish(harnessed, {
    ...reply,
    resolutionClaim: { kind: 'next_step', summary: 'Moved to Friday.' },
  });
  assert.ok(changed !== null);
  // What the customer sees is the separately decided fixed copy, never the changed claim.
  assert.equal(changed.content.text, WITHHELD_REPLY_TEXT);
  assert.equal(summaryOf(changed), WITHHELD_REPLY_TEXT);
  assert.notEqual(changed.messageId, reply.messageId);

  // The recorded preparation and its intent are untouched, and the changed part did not become
  // a second send intent behind them.
  const rows = harnessed.store.decisions().filter((row) => row.messageId === reply.messageId);
  assert.equal(rows.length, 2, 'the allow and its linked refusal');
  assert.deepEqual(rows.map((row) => row.outcome).sort(), ['allow', 'block']);
  assert.ok(rows.some((row) => row.outcome === 'block' && row.winningRule === 'replay_conflict'));
  // Exactly one send intent still names the reply's slot: the changed part never claimed one,
  // and the fixed copy is the only other message that was admitted.
  const intents = harnessed.store.intents();
  assert.deepEqual(
    intents
      .filter((intent) => intent.logicalRequestId === replySlot(COMPANY, reply.messageId))
      .map((intent) => intent.decisionId),
    [harnessed.store.decisions().find((row) => row.outcome === 'allow' && row.messageId === reply.messageId)?.decisionId],
  );
  // One original intent plus one distinct fallback intent: the fixed copy is its own message
  // with its own admitted projection, so the changed claim gained no second outbox.
  assert.deepEqual(
    intents.map((intent) => intent.logicalRequestId).sort(),
    [replySlot(COMPANY, reply.messageId), replySlot(COMPANY, changed.messageId)].sort(),
  );
  assert.notEqual(changed.messageId, reply.messageId, 'the fallback is its own message');
  assert.deepEqual(harnessed.saved[0], first, 'the saved reply is unchanged');
  assert.equal(JSON.stringify(harnessed.saved).includes('Moved to Friday.'), false);
});

test('a stored decision that carries no projection is never published from the raw text', async () => {
  const harnessed = harnessFor(COMPANY, 'redact');
  const reply = replyFor(COMPANY, 'Moved to Thursday.');

  // An earlier attempt recorded a disposition at this reply's slot without storing the
  // projection it admitted. It is an allow, so resuming it would publish whatever text the
  // caller happens to present.
  const recorded = await harnessed.service.evaluateContent({
    companyId: COMPANY,
    logicalRequestId: replySlot(COMPANY, reply.messageId),
    stage: 'preparation',
    direction: 'outbound',
    channel: 'web_chat',
    actor: { kind: 'automation' },
    messageId: reply.messageId,
    text: reply.content.text,
  });
  assert.equal(recorded.decision.outcome, 'allow');
  assert.equal(recorded.fields === undefined, false, 'the decision admitted a body');
  assert.equal(harnessed.store.intents().length, 0, 'nothing stored that projection');

  // Under the revision in force now that decision cannot be reproduced, so it authorizes no
  // text at all: the reply is refused and only the separately decided fixed copy is published.
  harnessed.store.seedRevision(revision(COMPANY, 'redact', 2));

  const published = await publish(harnessed, reply);
  assert.ok(published !== null);
  assert.equal(published.content.text, WITHHELD_REPLY_TEXT);
  assert.notEqual(published.messageId, reply.messageId);
  assert.equal(JSON.stringify(harnessed.saved).includes('Moved to Thursday.'), false);

  // The reply's own slot now holds a typed refusal and no send intent, so no text was ever
  // published out of a decision whose projection was missing.
  const rows = harnessed.store.decisions().filter((row) => row.messageId === reply.messageId);
  assert.equal(rows.some((row) => row.outcome === 'block'), true);
  assert.deepEqual(
    harnessed.store.intents().map((intent) => intent.logicalRequestId),
    [replySlot(COMPANY, published.messageId)],
    'only the fixed copy claimed an intent',
  );
  assert.deepEqual(
    harnessed.store.intents()[0]?.fields.values,
    {
      'resolutionClaim.kind': 'next_step',
      'resolutionClaim.summary': WITHHELD_REPLY_TEXT,
    },
  );
});

test('the complete projection of a reply is what the shared field list names', () => {
  // The writer decides exactly the shared set, so a field added to the contract is decided by
  // this path without a second list to keep in step.
  const reply = replyFor(COMPANY, 'Moved to Thursday.');
  assert.deepEqual(
    outboundProjectionFields(reply).map((field) => field.key),
    ['resolutionClaim.kind', 'resolutionClaim.summary'],
  );
});

test('admitted originals retain producer facts and platform fallbacks use their own author', async () => {
  const operationId = '7e6d5c4b-3a29-4f18-9e7d-6c5b4a392817';
  const reference = 'BK-7781';
  const declared: OutboundProducer = {
    authorKind: 'automation',
    observedOperation: {
      operationId, caseId: CASE, operationKey: 'booking.change',
      parametersDigest: `sha256:${'4f3d2c1b'.repeat(8)}`, attemptNumber: 1, status: 'confirmed',
      reference, requiresReconciliation: false, observedAt: NOW,
      slot: { date: '2026-03-06', startTime: '10:00' },
    },
    expectedNextStep: { actor: 'none', observedAt: NOW },
  };
  for (const [companyId, pii, expected] of [
    [COMPANY, 'redact', 'original'], [STRICT_COMPANY, 'block', 'fallback'],
  ] as const) {
    const harness = harnessFor(companyId, pii);
    const draft = buildConciergeReply({
      companyId, caseId: CASE, to: { channel: 'web_chat', address: ADDRESS },
      text: `Confirmation copied to ${SENTINEL}.`, createdAt: NOW,
      claim: { kind: 'action_confirmed', operationId, externalReference: reference },
    });
    const result = await harness.store.unitOfWork.transaction(companyId,
      (scope) => harness.writer.publishWithOrigin(scope, draft));

    assert.equal(result.kind, 'admitted');
    assert.equal(result.origin, expected);
    if (result.origin === 'original') {
      assert.equal(result.message.messageId, draft.messageId);
      assert.deepEqual(result.message.resolutionClaim, draft.resolutionClaim);
      assert.match(result.message.content.text, /\[email\]/);
      assert.equal(storedProducer(result, declared), declared);
    } else {
      assert.notEqual(result.message.messageId, draft.messageId);
      assert.deepEqual(result.message.resolutionClaim, { kind: 'next_step', summary: WITHHELD_REPLY_TEXT });
      assert.deepEqual(storedProducer(result, declared), { authorKind: 'system' });
    }
  }
});
