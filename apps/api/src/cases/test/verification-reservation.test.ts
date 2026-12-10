import assert from 'node:assert/strict';
import test from 'node:test';

import { CODE_CEILINGS, findVerificationSecrets } from '@teekirol/shared-types';

import {
  BOOKING,
  CASE_ID,
  CHAT_SESSION,
  COMPANY,
  EXPIRES,
  FIXTURE_RESPONSE,
  OTHER_SUBJECT,
  REGISTERED_VOICE,
  START,
  SUBJECT,
} from './support/documents.js';
import { createHarness, type Harness } from './support/harness.js';

/**
 * The durable, numbered attempt reservation.
 *
 * A proof check is no longer "ask the provider, then write down what happened". The slot is
 * counted and numbered in one atomic step *before* the provider is asked anything, and the
 * result is then applied to that exact reservation. These tests drive the identity runtime
 * directly — the path every caller uses, not only the web gateway — and assert the ordering,
 * the budget, the fail-closed settings read, and what happens to a result that arrives late, not
 * at all, or twice.
 */

/** The deployment bounds the harness is configured with; the store is told them explicitly. */
const POLICY = { attempts: 3, lifetimeSeconds: CODE_CEILINGS.challengeLifetimeSeconds };

interface Started {
  readonly harness: Harness;
  readonly verificationId: string;
}

async function start(harness: Harness): Promise<Started> {
  const started = await harness.startBookingVerification(CHAT_SESSION);
  assert.equal(started.kind, 'started');
  if (started.kind !== 'started') assert.fail('the verification did not start');
  harness.provider.expect(started.verification.verificationId, FIXTURE_RESPONSE);
  return { harness, verificationId: started.verification.verificationId };
}

function submit(
  harness: Harness,
  verificationId: string,
  response: string,
  correlationId: string,
  submissionId?: string,
) {
  return harness.service.submitVerificationResult({
    companyId: COMPANY,
    verificationId,
    response,
    presentedAddress: CHAT_SESSION,
    correlationId,
    ...(submissionId === undefined ? {} : { submissionId }),
  });
}

test('a slot is numbered before the provider is asked, and the reservation carries no answer', async () => {
  const harness = createHarness();
  const { verificationId } = await start(harness);

  // Observed from inside the provider call: the slot is already spent and numbered, and exactly
  // one reservation is waiting for this call's result.
  const observed: Array<{ used: number; pending: number[] }> = [];
  harness.provider.beforeCheck = async () => {
    const record = await harness.verifications.find(COMPANY, verificationId);
    observed.push({
      used: record?.verification.attempts.used ?? -1,
      pending: harness.verifications
        .reservationsFor(COMPANY, verificationId)
        .filter((reservation) => reservation.outcome === 'pending')
        .map((reservation) => reservation.attemptNumber),
    });
  };

  const wrong = await submit(harness, verificationId, 'not-the-code-9f2a', 'correlation-wrong');
  assert.equal(wrong.kind, 'incorrect_response');
  const right = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-right');
  assert.equal(right.kind, 'verified');

  // Each provider call saw the slot already counted, and only its own reservation pending.
  assert.deepEqual(observed, [
    { used: 1, pending: [1] },
    { used: 2, pending: [2] },
  ]);

  const reservations = harness.verifications.reservationsFor(COMPANY, verificationId);
  assert.deepEqual(
    reservations.map((reservation) => [reservation.attemptNumber, reservation.outcome, reservation.effectiveLimit]),
    [
      [1, 'mismatched', 3],
      [2, 'matched', 3],
    ],
  );

  // The reservation is proof-free: no response, no challenge handle, no digest of either in the
  // numbers, the identifiers or the stored document.
  const serialised = JSON.stringify(reservations);
  assert.ok(!serialised.includes(FIXTURE_RESPONSE));
  assert.ok(!serialised.includes('not-the-code-9f2a'));
  assert.ok(!serialised.includes('fake-handle'));
  assert.ok(!serialised.includes('response'));
  assert.deepEqual(findVerificationSecrets(reservations), []);
  for (const reservation of reservations) {
    assert.ok(!reservation.reservationId.includes(FIXTURE_RESPONSE));
  }
});

test('a tightened tenant attempt cap stops the third answer before the provider is asked', async () => {
  const harness = createHarness({ challengeLimits: { read: async () => ({ attempts: 2 }) } });
  const { verificationId } = await start(harness);

  const stored = await harness.verifications.find(COMPANY, verificationId);
  assert.equal(stored?.verification.attempts.limit, 2, 'the issued challenge carries the tightened cap');

  const first = await submit(harness, verificationId, '000000', 'correlation-one');
  assert.equal(first.kind, 'incorrect_response');
  if (first.kind !== 'incorrect_response') return;
  assert.equal(first.attemptsRemaining, 1);

  const second = await submit(harness, verificationId, '000000', 'correlation-two');
  assert.equal(second.kind, 'incorrect_response');
  if (second.kind !== 'incorrect_response') return;
  assert.equal(second.attemptsRemaining, 0);
  assert.equal(second.verification.status, 'locked');

  const third = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-three');
  assert.equal(third.kind, 'denied');
  if (third.kind !== 'denied') return;
  assert.equal(third.reason, 'attempts_exhausted');
  assert.equal(harness.provider.checksFor(verificationId), 2, 'the refused answer never reached the provider');
  assert.deepEqual(
    harness.verifications.reservationsFor(COMPANY, verificationId).map((reservation) => reservation.attemptNumber),
    [1, 2],
  );
});

test('a challenge tightened after issue ends at the shorter life, before any provider I/O', async () => {
  let lifetime: number | null = null;
  const harness = createHarness({
    challengeLimits: {
      read: async () => (lifetime === null ? null : { lifetimeSeconds: lifetime }),
    },
  });
  const { verificationId } = await start(harness);

  // Issued under the deployment lifetime; the tenant then shortens it to one minute.
  lifetime = 60;
  harness.clock.advanceTo('2026-03-04T02:16:00.000Z');

  const outcome = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-expired');
  assert.equal(outcome.kind, 'denied');
  if (outcome.kind !== 'denied') return;
  assert.equal(outcome.reason, 'verification_expired');
  assert.equal(outcome.verification?.status, 'expired');
  assert.equal(harness.provider.checksFor(verificationId), 0, 'an expired challenge spends no provider call');
  assert.deepEqual(harness.verifications.reservationsFor(COMPANY, verificationId), []);
});

test('an expired challenge is decided once, and every later call reports that same decided expiry', async () => {
  const harness = createHarness();
  const { verificationId } = await start(harness);

  // The first submission reaches the expiry, is refused without a slot and moves the challenge on
  // to its terminal expiry, leaving one proof-free refusal decision behind. An expired challenge
  // consumes no attempt, so the customer may submit against it as often as they retry: every later
  // call is an equal terminal review of that same decided expiry — not a new slot and not a new
  // disposition — even when the submitted command time has moved since.
  const instants = Array.from({ length: 9 }, (_, index) =>
    new Date(Date.parse(EXPIRES) + index * 1000).toISOString(),
  );
  for (const at of instants) {
    harness.clock.advanceTo(at);
    const outcome = await submit(harness, verificationId, FIXTURE_RESPONSE, `correlation-expired-${at}`);
    assert.equal(outcome.kind, 'denied');
    if (outcome.kind !== 'denied') return;
    assert.equal(outcome.reason, 'verification_expired', 'every call reports the already decided expiry');
    assert.equal(outcome.verification?.status, 'expired');
  }

  // No submission reserved a slot, spent an attempt or put the answer to the provider.
  assert.equal(harness.provider.checksFor(verificationId), 0, 'a refused submission never reaches the provider');
  assert.deepEqual(harness.verifications.reservationsFor(COMPANY, verificationId), []);
  const stored = await harness.verifications.find(COMPANY, verificationId);
  assert.equal(stored?.verification.attempts.used, 0, 'a refused submission spends no attempt');
  assert.equal(stored?.verification.status, 'expired');

  // One typed refusal, written by the call that reached the expiry; the terminal rereads append
  // nothing beside it and no slot is numbered for them.
  const decisions = harness.verifications.decisionsFor(COMPANY, verificationId);
  assert.deepEqual(
    decisions.map((decision) => [decision.stage, decision.evaluationSequence, decision.outcome, decision.winningRule]),
    [['verification_refuse', 1, 'block', 'challenge_expired']],
  );
  assert.deepEqual(decisions[0]?.ruleUnit, { unit: 'attempts', checked: 0, ceiling: 3 });
  assert.equal(decisions[0]?.occurredAt, EXPIRES, 'the decision keeps the instant the expiry was decided at');
  assert.equal(decisions[0]?.previousDecisionId, undefined);
  assert.equal(decisions[0]?.logicalRequestId, verificationId, 'the scope is the opaque verification id');
  assert.equal(decisions[0]?.caseId, CASE_ID);
  assert.deepEqual(decisions[0]?.matchCounts, []);

  // The evidence never carries the answer or the handle.
  const serialised = JSON.stringify(decisions);
  assert.ok(!serialised.includes(FIXTURE_RESPONSE));
  assert.ok(!serialised.includes('fake-handle'));
  assert.ok(!serialised.includes('response'));
  assert.deepEqual(findVerificationSecrets(decisions), []);

  // The same submission again at a later instant is that same decided expiry, so nothing is
  // appended and nothing is reserved.
  harness.clock.advanceTo(instants[instants.length - 1]!);
  const replayed = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-expired-replay');
  assert.equal(replayed.kind === 'denied' ? replayed.reason : null, 'verification_expired');
  assert.equal(harness.verifications.decisionsFor(COMPANY, verificationId).length, 1);
  assert.deepEqual(harness.verifications.reservationsFor(COMPANY, verificationId), []);
});

test('a tenant settings read that fails refuses the attempt instead of using the default', async () => {
  let failing = false;
  const harness = createHarness({
    challengeLimits: {
      read: async () => {
        if (failing) throw new Error('the revision is not readable');
        return null;
      },
    },
  });
  const { verificationId } = await start(harness);

  failing = true;
  const outcome = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-unreadable');
  assert.equal(outcome.kind, 'retry');
  if (outcome.kind !== 'retry') return;
  assert.equal(outcome.reason, 'settings_unavailable');

  assert.equal(harness.provider.checksFor(verificationId), 0, 'no answer was evaluated');
  assert.deepEqual(harness.verifications.reservationsFor(COMPANY, verificationId), [], 'no slot was taken');
  const stored = await harness.verifications.find(COMPANY, verificationId);
  assert.equal(stored?.verification.attempts.used, 0);
  assert.equal(stored?.verification.status, 'pending');
});

test('the last reserved slot can still succeed, because the finish never counts it twice', async () => {
  const harness = createHarness({ attemptLimit: 1 });
  const { verificationId } = await start(harness);

  const outcome = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-last');
  assert.equal(outcome.kind, 'verified');
  if (outcome.kind !== 'verified') return;
  assert.equal(outcome.verification.attemptsUsed, 1);
  assert.equal(outcome.verification.attemptsRemaining, 0);
  assert.equal(outcome.actor.actorId, SUBJECT);

  const stored = await harness.verifications.find(COMPANY, verificationId);
  assert.equal(stored?.verification.status, 'succeeded');
  assert.equal(stored?.verification.attempts.used, 1, 'the slot was counted once, at reservation time');
  assert.deepEqual(
    harness.verifications
      .reservationsFor(COMPANY, verificationId)
      .map((reservation) => [reservation.attemptNumber, reservation.effectiveLimit, reservation.outcome]),
    [[1, 1, 'matched']],
  );
});

test('a wrong answer on the last reserved slot locks it, and no further provider call is made', async () => {
  const harness = createHarness({ attemptLimit: 1 });
  const { verificationId } = await start(harness);

  const wrong = await submit(harness, verificationId, '000000', 'correlation-last-wrong');
  assert.equal(wrong.kind, 'incorrect_response');
  if (wrong.kind !== 'incorrect_response') return;
  assert.equal(wrong.attemptsRemaining, 0);
  assert.equal(wrong.verification.status, 'locked');

  const after = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-after-lock');
  assert.equal(after.kind, 'denied');
  if (after.kind !== 'denied') return;
  assert.equal(after.reason, 'attempts_exhausted');
  assert.equal(harness.provider.checksFor(verificationId), 1);
});

test('the expiry instant itself refuses the answer and reserves nothing', async () => {
  const harness = createHarness();
  const { verificationId } = await start(harness);

  harness.clock.advanceTo(EXPIRES);
  const outcome = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-edge');
  assert.equal(outcome.kind, 'denied');
  if (outcome.kind !== 'denied') return;
  assert.equal(outcome.reason, 'verification_expired');
  assert.equal(outcome.verification?.status, 'expired');
  assert.equal(harness.provider.checksFor(verificationId), 0);
  assert.deepEqual(harness.verifications.reservationsFor(COMPANY, verificationId), []);
});

test('a thrown provider call records an unknown result, keeps the slot spent and leaks no text', async () => {
  const harness = createHarness();
  const { verificationId } = await start(harness);

  harness.provider.throwOnNextCheck = new Error(`adapter exploded while checking ${FIXTURE_RESPONSE}`);
  const outcome = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-throw');
  assert.equal(outcome.kind, 'retry');
  if (outcome.kind !== 'retry') return;
  assert.equal(outcome.reason, 'outcome_unknown');

  const serialised = JSON.stringify(outcome);
  assert.ok(!serialised.includes('adapter exploded'), 'provider exception text is never carried');
  assert.ok(!serialised.includes(FIXTURE_RESPONSE));

  assert.equal(harness.provider.checksFor(verificationId), 1, 'the answer was asked about once');
  const stored = await harness.verifications.find(COMPANY, verificationId);
  assert.equal(stored?.verification.status, 'pending');
  assert.equal(stored?.verification.attempts.used, 1, 'the reserved slot stays spent');
  assert.deepEqual(
    harness.verifications
      .reservationsFor(COMPANY, verificationId)
      .map((reservation) => [reservation.attemptNumber, reservation.outcome]),
    [[1, 'unknown']],
  );

  // The customer can still answer again, and the second slot decides it.
  const recovered = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-recovered');
  assert.equal(recovered.kind, 'verified');
});

test('provider exception text and hostile metadata never reach the outcome or the evidence', async () => {
  const harness = createHarness();
  const { verificationId } = await start(harness);

  harness.provider.throwOnNextCheck = new Error(`adapter exploded while checking ${FIXTURE_RESPONSE}`);
  const thrown = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-throw-text');
  assert.equal(thrown.kind, 'retry');
  if (thrown.kind !== 'retry') return;
  assert.equal(thrown.reason, 'outcome_unknown');
  assert.equal(thrown.detail, 'the provider call did not return an outcome');

  // A response this build never produces is an unknown outcome, and nothing it carries is
  // copied into the reply, the reservation or the decision.
  harness.provider.corruptNext = {
    status: 'unavailable',
    observedAt: START,
    error: { code: `pwned-${FIXTURE_RESPONSE}`, detail: FIXTURE_RESPONSE, retryable: true },
  };
  const corrupted = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-corrupt');
  assert.equal(corrupted.kind, 'retry');
  if (corrupted.kind !== 'retry') return;
  assert.equal(corrupted.reason, 'provider_unavailable');
  assert.equal(corrupted.detail, 'the provider is not available');

  harness.provider.corruptNext = { status: 'accepted', observedAt: START };
  const unknownShape = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-shape');
  assert.equal(unknownShape.kind, 'retry');
  if (unknownShape.kind !== 'retry') return;
  assert.equal(unknownShape.detail, 'the provider reported an unknown answer');

  const serialised = JSON.stringify([
    thrown,
    corrupted,
    unknownShape,
    harness.verifications.decisionsFor(COMPANY, verificationId),
  ]);
  assert.ok(!serialised.includes('adapter exploded'));
  assert.ok(!serialised.includes('pwned-'));
  assert.ok(!serialised.includes(FIXTURE_RESPONSE));

  // Each unanswered call still spent its slot, and each slot settled as unknown.
  assert.deepEqual(
    harness.verifications
      .reservationsFor(COMPANY, verificationId)
      .map((reservation) => [reservation.attemptNumber, reservation.outcome]),
    [
      [1, 'unknown'],
      [2, 'unknown'],
      [3, 'unknown'],
    ],
  );
});

test('two independent callers cannot both succeed, and the late result never overwrites the grant', async () => {
  const harness = createHarness();
  const { verificationId } = await start(harness);

  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let heldOnce = false;
  harness.provider.beforeCheck = async () => {
    if (heldOnce) return;
    heldOnce = true;
    await held;
  };

  // The first caller reserves slot 1 and is held inside its provider call.
  const first = submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-first');
  await new Promise((resolve) => setImmediate(resolve));

  // A second caller arrives with its own read of the record, so it takes its own slot rather
  // than losing the compare-and-swap of the first.
  const second = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-second');
  assert.equal(second.kind, 'verified');

  release?.();
  const late = await first;
  assert.equal(late.kind, 'denied', 'a second terminal success is impossible');
  if (late.kind !== 'denied') return;
  assert.equal(late.reason, 'verification_not_pending');

  const stored = await harness.verifications.find(COMPANY, verificationId);
  assert.equal(stored?.verification.status, 'succeeded');
  assert.equal(stored?.verification.attempts.used, 2);
  assert.equal(harness.audit.events.length, 1, 'the verification is granted once');
  assert.equal(harness.cases.get(COMPANY, (stored?.verification.caseId ?? ''))?.linkedChannels.length, 1);

  // The winner's verdict is applied to its own slot. The late match arrives after the challenge
  // already succeeded, so its slot settles conservatively: a result that can no longer be
  // applied is never left reading as a match.
  assert.deepEqual(
    harness.verifications
      .reservationsFor(COMPANY, verificationId)
      .map((reservation) => [reservation.attemptNumber, reservation.outcome]),
    [
      [1, 'unknown'],
      [2, 'matched'],
    ],
  );
});

test('every slot leaves a linked, proof-free reserve and settlement decision', async () => {
  const harness = createHarness();
  const { verificationId } = await start(harness);

  await submit(harness, verificationId, 'not-the-code-9f2a', 'correlation-decision-wrong');
  await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-decision-right');

  const decisions = harness.verifications.decisionsFor(COMPANY, verificationId);
  assert.deepEqual(
    decisions.map((decision) => [decision.stage, decision.evaluationSequence, decision.outcome, decision.winningRule]),
    [
      ['verification_reserve', 1, 'allow', 'challenge_reserved'],
      ['verification_settle', 1, 'block', 'challenge_mismatched'],
      ['verification_reserve', 2, 'allow', 'challenge_reserved'],
      ['verification_settle', 2, 'allow', 'allowed'],
    ],
  );

  // The result of a slot names the decision that took that slot, so the pair is linked by the
  // opaque verification scope, the slot number and the prior decision.
  assert.equal(decisions[0]?.previousDecisionId, undefined);
  assert.equal(decisions[1]?.previousDecisionId, decisions[0]?.decisionId);
  assert.equal(decisions[2]?.previousDecisionId, undefined);
  assert.equal(decisions[3]?.previousDecisionId, decisions[2]?.decisionId);

  for (const decision of decisions) {
    assert.equal(decision.logicalRequestId, verificationId, 'the scope is the opaque verification id');
    assert.equal(decision.caseId, CASE_ID, 'the evidence is scoped to the case it belongs to');
    assert.deepEqual(decision.matchCounts, [], 'no per-class counts are recorded');
    assert.equal(decision.ruleUnit?.unit, 'attempts');
    assert.equal(decision.ruleUnit?.checked, decision.evaluationSequence);
  }
  assert.deepEqual(decisions[0]?.ruleUnit, { unit: 'attempts', checked: 1, ceiling: 3 });

  // The evidence never carries the answer, the handle or provider text.
  const serialised = JSON.stringify(decisions);
  assert.ok(!serialised.includes(FIXTURE_RESPONSE));
  assert.ok(!serialised.includes('not-the-code-9f2a'));
  assert.ok(!serialised.includes('fake-handle'));
  assert.ok(!serialised.includes('response'));
  assert.deepEqual(findVerificationSecrets(decisions), []);
  assert.ok(!decisions[0]?.decisionId.includes(FIXTURE_RESPONSE));
});

test('a record reassigned while the provider was checking cannot be verified', async () => {
  const harness = createHarness();
  const { verificationId } = await start(harness);

  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  harness.provider.beforeCheck = async () => {
    await held;
  };

  const inFlight = submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-reassigned');
  await new Promise((resolve) => setImmediate(resolve));

  // The record changes hands while the provider is answering this subject's answer.
  harness.resources.setResource({
    companyId: COMPANY,
    resourceType: 'booking',
    resourceId: BOOKING,
    ownerActorIds: [OTHER_SUBJECT],
    registeredContacts: [REGISTERED_VOICE],
  });
  release?.();

  const outcome = await inFlight;
  assert.equal(outcome.kind, 'denied');
  if (outcome.kind !== 'denied') return;
  assert.equal(outcome.reason, 'authority_missing');
  assert.equal(harness.audit.events.length, 0, 'no actor is minted');

  const stored = await harness.verifications.find(COMPANY, verificationId);
  assert.equal(stored?.verification.status, 'failed');
  assert.equal(stored?.verification.attempts.used, 1, 'the slot stays spent');
  assert.deepEqual(
    harness.verifications
      .reservationsFor(COMPANY, verificationId)
      .map((reservation) => [reservation.attemptNumber, reservation.outcome]),
    [[1, 'unknown']],
  );
  const settlement = harness.verifications
    .decisionsFor(COMPANY, verificationId)
    .find((decision) => decision.stage === 'verification_settle');
  assert.equal(settlement?.outcome, 'block');
  assert.equal(settlement?.winningRule, 'challenge_unknown');
});

test('an extra answer after the last slot is reserved cannot lock the in-flight one', async () => {
  const harness = createHarness({ attemptLimit: 1 });
  const { verificationId } = await start(harness);

  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  harness.provider.beforeCheck = async () => {
    await held;
  };

  // The last permitted slot is reserved and the provider is being asked, still unanswered.
  const last = submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-last-held');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.provider.checksFor(verificationId), 1);

  // A second answer arrives while that slot is in flight. It is refused without a provider call
  // and without retiring the challenge: only the slot already given out can decide it.
  const extra = await submit(harness, verificationId, '000000', 'correlation-extra');
  assert.equal(extra.kind, 'denied');
  if (extra.kind !== 'denied') return;
  assert.equal(extra.reason, 'attempts_exhausted');
  const during = await harness.verifications.find(COMPANY, verificationId);
  assert.equal(during?.verification.status, 'pending', 'the in-flight last slot is still eligible');
  assert.equal(harness.provider.checksFor(verificationId), 1, 'the refused answer never reached the provider');

  release?.();
  const outcome = await last;
  assert.equal(outcome.kind, 'verified');
  if (outcome.kind !== 'verified') return;
  assert.equal(outcome.verification.status, 'succeeded');
  assert.equal(outcome.verification.attemptsUsed, 1);

  // The refused answer still leaves typed refusal evidence, numbered beside the slot it did not
  // take and never replacing the reserved slot's own decisions.
  assert.deepEqual(
    harness.verifications
      .decisionsFor(COMPANY, verificationId)
      .map((decision) => [decision.stage, decision.evaluationSequence, decision.outcome, decision.winningRule]),
    [
      ['verification_reserve', 1, 'allow', 'challenge_reserved'],
      ['verification_refuse', 2, 'block', 'challenge_attempts_exhausted'],
      ['verification_settle', 1, 'allow', 'allowed'],
    ],
  );
  assert.equal(harness.provider.checksFor(verificationId), 1);
});

test('a match that returns at the expiry cannot verify, and its slot settles conservatively', async () => {
  const harness = createHarness();
  const { verificationId } = await start(harness);

  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  harness.provider.beforeCheck = async () => {
    await held;
  };

  const inFlight = submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-slow');
  await new Promise((resolve) => setImmediate(resolve));
  // The provider answers only at the expiry instant itself, which is already too late.
  harness.clock.advanceTo(EXPIRES);
  release?.();

  const outcome = await inFlight;
  assert.equal(outcome.kind, 'denied');
  if (outcome.kind !== 'denied') return;
  assert.equal(outcome.reason, 'verification_expired');
  assert.equal(outcome.verification?.status, 'expired');
  assert.equal(harness.audit.events.length, 0, 'nothing is granted');
  assert.equal(harness.provider.checksFor(verificationId), 1, 'the answer was asked about once');

  const stored = await harness.verifications.find(COMPANY, verificationId);
  assert.equal(stored?.verification.status, 'expired');
  assert.equal(stored?.verification.attempts.used, 1, 'the slot stays spent');
  assert.deepEqual(
    harness.verifications
      .reservationsFor(COMPANY, verificationId)
      .map((reservation) => [reservation.attemptNumber, reservation.outcome]),
    [[1, 'unknown']],
  );
  const settlement = harness.verifications
    .decisionsFor(COMPANY, verificationId)
    .find((decision) => decision.stage === 'verification_settle');
  assert.equal(settlement?.outcome, 'block');
  assert.equal(settlement?.winningRule, 'challenge_expired');
});

test('a slot abandoned by a restart stays spent and is recorded once when it goes idle', async () => {
  const harness = createHarness();
  const { verificationId } = await start(harness);

  // A process reserved the only reported slot and died before the provider answered.
  const crashed = await harness.verifications.reserveAttempt({
    companyId: COMPANY,
    verificationId,
    attemptedAt: START,
    expectedAttemptsUsed: 0,
    policy: { attempts: 3, lifetimeSeconds: 900 },
  });
  assert.equal(crashed.kind, 'reserved');

  // The next answer arrives after the idle bound: the abandoned slot is recorded conservatively
  // rather than left ambiguous, and it is not handed out again.
  harness.clock.advanceTo('2026-03-04T02:16:30.000Z');
  const outcome = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-after-idle');
  assert.equal(outcome.kind, 'verified');

  assert.deepEqual(
    harness.verifications
      .reservationsFor(COMPANY, verificationId)
      .map((reservation) => [reservation.attemptNumber, reservation.outcome]),
    [
      [1, 'unknown'],
      [2, 'matched'],
    ],
  );
  const stored = await harness.verifications.find(COMPANY, verificationId);
  assert.equal(stored?.verification.attempts.used, 2, 'the abandoned slot was never handed out again');

  // One settlement decision per slot: the abandoned slot's evidence is appended exactly once.
  const decisions = harness.verifications.decisionsFor(COMPANY, verificationId);
  assert.deepEqual(
    decisions.map((decision) => [decision.stage, decision.evaluationSequence, decision.winningRule]),
    [
      ['verification_reserve', 1, 'challenge_reserved'],
      ['verification_settle', 1, 'challenge_unknown'],
      ['verification_reserve', 2, 'challenge_reserved'],
      ['verification_settle', 2, 'allowed'],
    ],
  );
  assert.equal(decisions[1]?.previousDecisionId, decisions[0]?.decisionId);
  assert.equal(new Set(decisions.map((decision) => decision.decisionId)).size, decisions.length);
});

test('a reservation that is already complete refuses a second finish', async () => {
  const harness = createHarness();
  const { verificationId } = await start(harness);

  const reserved = await harness.verifications.reserveAttempt({
    companyId: COMPANY,
    verificationId,
    attemptedAt: START,
    expectedAttemptsUsed: 0,
    policy: { attempts: 3, lifetimeSeconds: 900 },
  });
  assert.equal(reserved.kind, 'reserved');
  if (reserved.kind !== 'reserved') return;

  const first = await harness.verifications.completeAttempt({
    companyId: COMPANY,
    verificationId,
    reservation: reserved.reservation,
    outcome: 'mismatched',
    completedAt: START,
    policy: POLICY,
  });
  assert.equal(first.kind, 'settled');

  const second = await harness.verifications.completeAttempt({
    companyId: COMPANY,
    verificationId,
    reservation: reserved.reservation,
    outcome: 'matched',
    completedAt: START,
    policy: POLICY,
  });
  assert.equal(second.kind, 'stale_reservation');

  const stored = await harness.verifications.find(COMPANY, verificationId);
  assert.equal(stored?.verification.status, 'pending');
  assert.equal(stored?.verification.attempts.used, 1);
  assert.deepEqual(
    harness.verifications
      .reservationsFor(COMPANY, verificationId)
      .map((reservation) => reservation.outcome),
    ['mismatched'],
  );
});

test('a slot left pending by a crash is never handed out again when the customer answers after a restart', async () => {
  const harness = createHarness();
  const { verificationId } = await start(harness);

  // A process reserved a slot and died before the provider answered: nothing is recorded but the
  // spent count, and the reservation is left waiting for a result nobody will report.
  const crashed = await harness.verifications.reserveAttempt({
    companyId: COMPANY,
    verificationId,
    attemptedAt: START,
    expectedAttemptsUsed: 0,
    policy: { attempts: 3, lifetimeSeconds: 900 },
  });
  assert.equal(crashed.kind, 'reserved');
  assert.equal(harness.provider.checksFor(verificationId), 0);

  // After the restart the customer answers again through the public runtime. The abandoned slot
  // is not reused: the new answer takes the next number, so two answers can never share a slot.
  const outcome = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-restart');
  assert.equal(outcome.kind, 'verified');

  // The abandoned slot is reconciled by the success itself: nobody can still report it, the
  // sibling can no longer affect the challenge, and observation of a later provider verdict is
  // uncertain — so it is recorded as an `unknown` result. The slot stays spent and it is settled
  // once, in the same step that granted the challenge, beside the slot that matched.
  assert.deepEqual(
    harness.verifications
      .reservationsFor(COMPANY, verificationId)
      .map((reservation) => [reservation.attemptNumber, reservation.outcome]),
    [
      [1, 'unknown'],
      [2, 'matched'],
    ],
  );
  const decisions = harness.verifications.decisionsFor(COMPANY, verificationId);
  const abandonedReserve = decisions.find(
    (decision) => decision.stage === 'verification_reserve' && decision.evaluationSequence === 1,
  );
  const abandonedSettle = decisions.find(
    (decision) => decision.stage === 'verification_settle' && decision.evaluationSequence === 1,
  );
  assert.ok(abandonedReserve !== undefined && abandonedSettle !== undefined);
  assert.equal(
    abandonedSettle?.previousDecisionId,
    abandonedReserve?.decisionId,
    'the abandoned slot keeps one settlement decision, linked to its own reserve record',
  );
  const stored = await harness.verifications.find(COMPANY, verificationId);
  assert.equal(stored?.verification.attempts.used, 2, 'the abandoned slot was never handed out again');
  assert.equal(harness.provider.checksFor(verificationId), 1);

  // A later answer against the abandoned slot is refused as superseded and never applied: the
  // challenge already has its outcome, so a late result cannot advance it or revive it.
  const late = await harness.verifications.completeAttempt({
    companyId: COMPANY,
    verificationId,
    reservation: crashed.reservation,
    outcome: 'matched',
    completedAt: START,
    policy: POLICY,
  });
  assert.equal(late.kind, 'superseded');
  const afterLate = await harness.verifications.find(COMPANY, verificationId);
  assert.equal(afterLate?.verification.status, 'succeeded');
  assert.equal(afterLate?.verification.attempts.used, 2);
});

test('the expiry sweep records a slot a crash left waiting as unknown, and it stays spent', async () => {
  const harness = createHarness();
  const { verificationId } = await start(harness);

  const crashed = await harness.verifications.reserveAttempt({
    companyId: COMPANY,
    verificationId,
    attemptedAt: START,
    expectedAttemptsUsed: 0,
    policy: { attempts: 3, lifetimeSeconds: 900 },
  });
  assert.equal(crashed.kind, 'reserved');

  harness.clock.advanceTo(EXPIRES);
  assert.deepEqual(await harness.service.expireDueVerifications(COMPANY, EXPIRES), { checked: 1, expired: 1 });

  assert.deepEqual(
    harness.verifications
      .reservationsFor(COMPANY, verificationId)
      .map((reservation) => [reservation.attemptNumber, reservation.outcome]),
    [[1, 'unknown']],
  );
  const stored = await harness.verifications.find(COMPANY, verificationId);
  assert.equal(stored?.verification.status, 'expired');
  assert.equal(stored?.verification.attempts.used, 1, 'the slot the crash spent stays spent');
});

test('an ownership reread that waits across the deadline cannot verify, and its slot settles unknown', async () => {
  const harness = createHarness();
  const { verificationId } = await start(harness);

  // The challenge was issued under the deployment lifetime, so this slot ends at its own deadline.
  const deadline = '2026-03-04T02:30:00.000Z';
  const inTime = '2026-03-04T02:29:59.000Z';

  // The provider answers one second before the deadline, so the verdict is known in time.
  harness.provider.beforeCheck = async () => {
    harness.clock.advanceTo(inTime);
  };
  // The awaited ownership reread that follows the answer is then held until the deadline itself.
  // The instant the verdict is applied must be the one sampled after that wait, never one taken
  // before it, or a check that stalled across the deadline would still verify.
  const describe = harness.resources.describe.bind(harness.resources);
  let waited = false;
  harness.resources.describe = async (input) => {
    if (!waited && Date.parse(harness.clock.now()) >= Date.parse(inTime)) {
      waited = true;
      harness.clock.advanceTo(deadline);
    }
    return describe(input);
  };

  const outcome = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-slow-ownership');
  assert.equal(outcome.kind, 'denied');
  if (outcome.kind !== 'denied') return;
  assert.equal(outcome.reason, 'verification_expired');
  assert.equal(harness.audit.events.length, 0, 'nothing is granted after the deadline');
  assert.equal(harness.provider.checksFor(verificationId), 1, 'the answer was asked about once');

  const stored = await harness.verifications.find(COMPANY, verificationId);
  assert.equal(stored?.verification.attempts.used, 1, 'the slot stays spent');
  assert.deepEqual(
    harness.verifications
      .reservationsFor(COMPANY, verificationId)
      .map((reservation) => [reservation.attemptNumber, reservation.outcome]),
    [[1, 'unknown']],
  );
  const settlement = harness.verifications
    .decisionsFor(COMPANY, verificationId)
    .find((decision) => decision.stage === 'verification_settle');
  assert.equal(settlement?.outcome, 'block');
  assert.equal(settlement?.winningRule, 'challenge_expired');
});

test('two terminal submissions in one tick are two records, and each exact retry reads its own', async () => {
  const harness = createHarness({ attemptLimit: 1 });
  const { verificationId } = await start(harness);

  // The one permitted answer is wrong, so the challenge locks with its only slot spent.
  const locked = await submit(harness, verificationId, '000000', 'correlation-lock', 'submission-lock');
  assert.equal(locked.kind, 'incorrect_response');
  assert.equal(harness.provider.checksFor(verificationId), 1);

  // Both terminal submissions are refused at the same instant, each under its own opaque
  // reference: two submissions are two decisions, not one decided twice.
  const decidedAt = harness.clock.now();
  const first = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-alpha', 'submission-alpha');
  const second = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-beta', 'submission-beta');
  for (const outcome of [first, second]) {
    assert.equal(outcome.kind, 'denied');
    if (outcome.kind !== 'denied') return;
    assert.equal(outcome.reason, 'attempts_exhausted');
    assert.equal(outcome.verification?.status, 'locked');
    assert.equal(outcome.verification?.attemptsUsed, 1);
  }

  const alpha = harness.verifications.decisionForSubmission(COMPANY, verificationId, 'submission-alpha');
  const beta = harness.verifications.decisionForSubmission(COMPANY, verificationId, 'submission-beta');
  assert.ok(alpha !== undefined && beta !== undefined, 'each distinct submission leaves its own record');
  assert.notEqual(alpha.decisionId, beta.decisionId);
  for (const decision of [alpha, beta]) {
    assert.deepEqual(
      [decision.stage, decision.evaluationSequence, decision.outcome, decision.winningRule],
      ['verification_refuse', 1, 'block', 'challenge_attempts_exhausted'],
    );
    assert.equal(decision.occurredAt, decidedAt, 'both were decided at the same tick');
    assert.deepEqual(decision.ruleUnit, { unit: 'attempts', checked: 1, ceiling: 1 });
  }

  // A terminal submission spends no slot and asks the provider nothing.
  assert.equal(harness.provider.checksFor(verificationId), 1, 'no second proof call was made');
  assert.deepEqual(
    harness.verifications
      .reservationsFor(COMPANY, verificationId)
      .map((reservation) => [reservation.attemptNumber, reservation.outcome]),
    [[1, 'mismatched']],
  );

  // Repeating either reference is that same submission: the recorded disposition answers, and
  // nothing new is appended beside it.
  const replay = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-alpha-again', 'submission-alpha');
  assert.equal(replay.kind, 'denied');
  if (replay.kind !== 'denied') return;
  assert.equal(replay.reason, 'attempts_exhausted');
  assert.equal(
    harness.verifications.decisionForSubmission(COMPANY, verificationId, 'submission-alpha')?.decisionId,
    alpha.decisionId,
    'the exact retry is the same decision',
  );
  assert.equal(
    harness.verifications.decisionForSubmission(COMPANY, verificationId, 'submission-beta')?.decisionId,
    beta.decisionId,
  );
  assert.equal(harness.provider.checksFor(verificationId), 1, 'the retry never reaches the provider');
});

test('a terminal refusal that cannot be recorded is retried, never reported as decided', async () => {
  const harness = createHarness({ attemptLimit: 1 });
  const { verificationId } = await start(harness);
  const locked = await submit(harness, verificationId, '000000', 'correlation-lock-store', 'submission-lock-store');
  assert.equal(locked.kind, 'incorrect_response');
  const checks = harness.provider.checksFor(verificationId);

  // The ledger cannot take the refusal: nothing was decided, so nothing may be reported as if
  // it had been, and the customer is asked to retry.
  const record = harness.verifications.recordTerminalSubmission.bind(harness.verifications);
  harness.verifications.recordTerminalSubmission = async () => ({ kind: 'unavailable' });
  const unavailable = await submit(
    harness,
    verificationId,
    FIXTURE_RESPONSE,
    'correlation-store-failure',
    'submission-store-failure',
  );
  assert.equal(unavailable.kind, 'retry');
  if (unavailable.kind !== 'retry') return;
  assert.equal(unavailable.reason, 'decision_unavailable');
  assert.equal(
    harness.verifications.decisionForSubmission(COMPANY, verificationId, 'submission-store-failure'),
    undefined,
    'an unwritten refusal is not on the record',
  );
  assert.equal(harness.provider.checksFor(verificationId), checks, 'no proof is checked to fill the gap');

  // Once the store recovers, the same submission is recorded once and refused on the record.
  harness.verifications.recordTerminalSubmission = record;
  const retried = await submit(
    harness,
    verificationId,
    FIXTURE_RESPONSE,
    'correlation-store-recovered',
    'submission-store-failure',
  );
  assert.equal(retried.kind, 'denied');
  if (retried.kind !== 'denied') return;
  assert.equal(retried.reason, 'attempts_exhausted');
  assert.ok(
    harness.verifications.decisionForSubmission(COMPANY, verificationId, 'submission-store-failure') !== undefined,
    'the recovered retry leaves its one decision',
  );
  assert.equal(harness.provider.checksFor(verificationId), checks);
});

test('two concurrent submissions of one exact reference leave one record and one answer', async () => {
  const harness = createHarness({ attemptLimit: 1 });
  const { verificationId } = await start(harness);
  await submit(harness, verificationId, '000000', 'correlation-lock-concurrent', 'submission-lock-concurrent');
  const checks = harness.provider.checksFor(verificationId);

  // Both callers submit the same reference together, so the store sees one submission and must
  // both answer it and record it once.
  const replayed: boolean[] = [];
  const record = harness.verifications.recordTerminalSubmission.bind(harness.verifications);
  harness.verifications.recordTerminalSubmission = async (input) => {
    const recorded = await record(input);
    if (recorded.kind === 'recorded') replayed.push(recorded.replayed);
    return recorded;
  };

  const outcomes = await Promise.all([
    submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-concurrent-a', 'submission-concurrent'),
    submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-concurrent-b', 'submission-concurrent'),
  ]);
  harness.verifications.recordTerminalSubmission = record;

  for (const outcome of outcomes) {
    assert.equal(outcome.kind, 'denied');
    if (outcome.kind !== 'denied') return;
    assert.equal(outcome.reason, 'attempts_exhausted');
    assert.equal(outcome.verification?.status, 'locked');
  }
  assert.deepEqual(replayed.sort(), [false, true], 'one submission was recorded, the other replayed it');
  assert.equal(
    harness.verifications.decisionForSubmission(COMPANY, verificationId, 'submission-concurrent')?.winningRule,
    'challenge_attempts_exhausted',
  );
  assert.equal(harness.provider.checksFor(verificationId), checks, 'no concurrent proof call was made');
});

test('a normal settlement keeps the effective lifetime and mints the actor at the fenced instant', async () => {
  let lifetime: number | null = null;
  const harness = createHarness({
    challengeLimits: {
      read: async () => (lifetime === null ? null : { lifetimeSeconds: lifetime }),
    },
  });
  const { verificationId } = await start(harness);

  // The tenant shortens the life after issue, so the slot taken next records the shorter
  // deadline — and a result known inside it still settles normally.
  lifetime = 60;
  const answeredAt = '2026-03-04T02:15:30.000Z';
  harness.clock.advanceTo(answeredAt);

  const outcome = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-tightened-in-time');
  assert.equal(outcome.kind, 'verified');
  if (outcome.kind !== 'verified') return;
  assert.equal(outcome.verification.completedAt, answeredAt);
  assert.equal(outcome.actor.authenticatedAt, answeredAt, 'the actor is minted at the instant the grant landed');
  assert.equal(harness.audit.events.length, 1);
  assert.equal(harness.audit.events[0]?.occurredAt, answeredAt);

  const [reservation] = harness.verifications.reservationsFor(COMPANY, verificationId);
  assert.equal(
    reservation?.effectiveExpiresAt,
    '2026-03-04T02:16:00.000Z',
    'the slot keeps the effective lifetime it was taken under',
  );
  assert.equal(reservation?.outcome, 'matched');
  assert.equal(
    outcome.verification.expiresAt,
    '2026-03-04T02:16:00.000Z',
    'the verified readback reports the deadline the grant was actually applied against',
  );
  const stored = await harness.verifications.find(COMPANY, verificationId);
  assert.equal(
    stored?.verification.expiresAt,
    '2026-03-04T02:16:00.000Z',
    'the settled record carries the effective deadline, not the superseded deployment lifetime',
  );
  assert.equal(stored?.verification.status, 'succeeded');
});

// ------------------------------------------------------ one submission holds one slot

test('a repeated submission reference is answered from the slot it already holds, even at lockout', async () => {
  const harness = createHarness({ attemptLimit: 1 });
  const { verificationId } = await start(harness);

  // The one permitted answer is wrong, so the challenge locks with its only slot spent and this
  // submission's answer decided by that slot.
  const first = await submit(
    harness,
    verificationId,
    'not-the-code-9f2a',
    'correlation-repeat-first',
    'submission-repeat',
  );
  assert.equal(first.kind, 'incorrect_response');
  if (first.kind !== 'incorrect_response') return;
  assert.equal(first.attemptsRemaining, 0);
  assert.equal(
    harness.verifications.reservationForSubmission(COMPANY, verificationId, 'submission-repeat')?.outcome,
    'mismatched',
  );
  const checks = harness.provider.checksFor(verificationId);

  // The same submission is presented again — with the matching code this time — against a
  // challenge that is already locked. It is the submission that was refused, so it is answered as
  // that refusal: no new slot, no new decision, no provider call, and no fresh lockout report.
  const replay = await submit(
    harness,
    verificationId,
    FIXTURE_RESPONSE,
    'correlation-repeat-second',
    'submission-repeat',
  );
  assert.equal(replay.kind, 'incorrect_response');
  if (replay.kind !== 'incorrect_response') return;
  assert.equal(replay.attemptsRemaining, 0, 'the budget is the one the slot spent');
  assert.equal(replay.recovery, first.recovery, 'the recorded refusal is the same typed answer');
  assert.equal(harness.provider.checksFor(verificationId), checks, 'the replay never reaches the provider');

  assert.equal(
    harness.verifications.reservationsFor(COMPANY, verificationId).length,
    1,
    'the replay took no second slot',
  );
  assert.equal(
    harness.verifications.decisionForSubmission(COMPANY, verificationId, 'submission-repeat'),
    undefined,
    'the replay appended no terminal disposition',
  );
  assert.deepEqual(
    harness.verifications
      .decisionsFor(COMPANY, verificationId)
      .map((decision) => [decision.stage, decision.winningRule]),
    [
      ['verification_reserve', 'challenge_reserved'],
      ['verification_settle', 'challenge_mismatched'],
    ],
    'the slot and its one settlement decision stand for the submission',
  );
  const stored = await harness.verifications.find(COMPANY, verificationId);
  assert.equal(stored?.verification.status, 'locked');
  assert.equal(stored?.verification.attempts.used, 1, 'the challenge spent exactly one slot');
  assert.equal(harness.audit.events.length, 0, 'nothing was granted');

  // A different reference is a different submission. It has no slot of its own, so it is refused on
  // the record, which is the contract a decided challenge already had.
  const distinct = await submit(
    harness,
    verificationId,
    FIXTURE_RESPONSE,
    'correlation-repeat-distinct',
    'submission-distinct',
  );
  assert.equal(distinct.kind, 'denied');
  if (distinct.kind !== 'denied') return;
  assert.equal(distinct.reason, 'attempts_exhausted');
  assert.ok(
    harness.verifications.decisionForSubmission(COMPANY, verificationId, 'submission-distinct') !== undefined,
    'a submission with no slot of its own is still refused on the record',
  );
  assert.equal(harness.provider.checksFor(verificationId), checks, 'still no proof call');
});

test('one submission presented twice at once spends one slot and asks the provider once', async () => {
  const harness = createHarness();
  const { verificationId } = await start(harness);

  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let checks = 0;
  harness.provider.beforeCheck = async () => {
    checks += 1;
    if (checks === 1) await held;
  };

  // The first presentation of the submission is held inside its provider call, with its slot
  // already spent and waiting.
  const first = submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-once-first', 'submission-once');
  await new Promise((resolve) => setImmediate(resolve));

  // The same reference arrives again while that slot is still in flight. It is the same
  // submission, so it is told to retry rather than given a second slot.
  const second = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-once-second', 'submission-once');
  assert.equal(second.kind, 'retry');
  if (second.kind !== 'retry') return;
  assert.equal(second.reason, 'attempt_conflict');

  release?.();
  const settled = await first;
  assert.equal(settled.kind, 'verified');

  // Independent oracles: the provider, the slots, the evidence and the grant.
  assert.equal(harness.provider.checksFor(verificationId), 1, 'one submission is one proof call');
  assert.deepEqual(
    harness.verifications
      .reservationsFor(COMPANY, verificationId)
      .map((reservation) => [reservation.attemptNumber, reservation.outcome]),
    [[1, 'matched']],
    'one submission holds one slot',
  );
  assert.deepEqual(
    harness.verifications
      .decisionsFor(COMPANY, verificationId)
      .map((decision) => [decision.stage, decision.evaluationSequence, decision.winningRule]),
    [
      ['verification_reserve', 1, 'challenge_reserved'],
      ['verification_settle', 1, 'allowed'],
    ],
    'one slot leaves one reserve and one settlement decision',
  );
  assert.equal(harness.audit.events.length, 1, 'the submission is granted once');
  const stored = await harness.verifications.find(COMPANY, verificationId);
  assert.equal(stored?.verification.attempts.used, 1, 'the challenge spent one slot');
});

test('a success settles its waiting sibling once, and the sibling’s late answer is superseded', async () => {
  const harness = createHarness();
  const { verificationId } = await start(harness);

  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let checks = 0;
  harness.provider.beforeCheck = async () => {
    checks += 1;
    if (checks === 1) await held;
  };

  // The first submission reserves its slot and is held inside the provider call.
  const waiting = submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-sibling-waiting', 'submission-waiting');
  await new Promise((resolve) => setImmediate(resolve));

  // A second submission takes the next slot and matches. Its success settles the sibling that is
  // still waiting, in the same step: nobody can still apply that slot, so it is recorded as an
  // `unknown` result and stays spent.
  const matched = await submit(harness, verificationId, FIXTURE_RESPONSE, 'correlation-sibling-matched', 'submission-matched');
  assert.equal(matched.kind, 'verified');
  if (matched.kind !== 'verified') return;

  const grantedExpiry = matched.verification.expiresAt;
  assert.deepEqual(
    harness.verifications
      .reservationsFor(COMPANY, verificationId)
      .map((reservation) => [reservation.attemptNumber, reservation.outcome]),
    [
      [1, 'unknown'],
      [2, 'matched'],
    ],
    'the sibling keeps its spent slot and gets a typed, proof-free outcome',
  );
  assert.deepEqual(
    harness.verifications
      .decisionsFor(COMPANY, verificationId)
      .map((decision) => [decision.stage, decision.evaluationSequence, decision.winningRule]),
    [
      ['verification_reserve', 1, 'challenge_reserved'],
      ['verification_reserve', 2, 'challenge_reserved'],
      ['verification_settle', 2, 'allowed'],
      ['verification_settle', 1, 'challenge_unknown'],
    ],
    'each slot keeps exactly one settlement decision',
  );
  assert.equal(harness.audit.events.length, 1, 'the challenge is granted once');
  assert.equal(harness.provider.checksFor(verificationId), 2, 'two submissions, two proof calls');

  // The held answer now arrives. It is linked to its slot but never applied: the challenge already
  // has its outcome, so nothing is granted, spent or decided a second time.
  release?.();
  const late = await waiting;
  assert.equal(late.kind, 'denied');
  if (late.kind !== 'denied') return;
  assert.equal(late.reason, 'verification_not_pending');

  assert.deepEqual(
    harness.verifications
      .reservationsFor(COMPANY, verificationId)
      .map((reservation) => [reservation.attemptNumber, reservation.outcome]),
    [
      [1, 'unknown'],
      [2, 'matched'],
    ],
    'the late answer rewrites no slot',
  );
  assert.deepEqual(
    harness.verifications.decisionsFor(COMPANY, verificationId).map((decision) => decision.stage),
    ['verification_reserve', 'verification_reserve', 'verification_settle', 'verification_settle'],
    'the late answer appends no second disposition',
  );
  assert.equal(harness.audit.events.length, 1, 'the grant is still exactly one');
  const stored = await harness.verifications.find(COMPANY, verificationId);
  assert.equal(stored?.verification.status, 'succeeded');
  assert.equal(stored?.verification.attempts.used, 2, 'each submitted answer kept its spent slot');
  assert.equal(stored?.verification.expiresAt, grantedExpiry, 'the grant keeps the deadline it was applied against');
});

test('a repeat of a wrong answer reports the budget its own slot left, and a fresh submission still answers', async () => {
  const harness = createHarness();
  const { verificationId } = await start(harness);

  const wrong = await submit(
    harness,
    verificationId,
    'not-the-code-9f2a',
    'correlation-live-first',
    'submission-live',
  );
  assert.equal(wrong.kind, 'incorrect_response');
  if (wrong.kind !== 'incorrect_response') return;
  assert.equal(wrong.attemptsRemaining, 2);
  const checks = harness.provider.checksFor(verificationId);

  // The same submission is presented again — with the matching code this time — against a
  // challenge that is still live. It is the submission that was refused, so it stays refused: the
  // same typed answer, the budget that slot left, no second slot, no disposition and no provider
  // call.
  const replay = await submit(
    harness,
    verificationId,
    FIXTURE_RESPONSE,
    'correlation-live-replay',
    'submission-live',
  );
  assert.equal(replay.kind, 'incorrect_response');
  if (replay.kind !== 'incorrect_response') return;
  assert.equal(replay.attemptsRemaining, 2, 'a replay never advertises more than the guarded budget');
  assert.equal(replay.recovery, wrong.recovery, 'the recorded refusal is the same typed answer');
  assert.equal(harness.provider.checksFor(verificationId), checks, 'the replay never reaches the provider');
  assert.deepEqual(
    harness.verifications.decisionsFor(COMPANY, verificationId).map((decision) => decision.stage),
    ['verification_reserve', 'verification_settle'],
    'the replay appended no second disposition',
  );

  // A fresh reference is a different submission, so it takes the next slot under the normal budget
  // and decides the challenge.
  const fresh = await submit(
    harness,
    verificationId,
    FIXTURE_RESPONSE,
    'correlation-live-fresh',
    'submission-fresh',
  );
  assert.equal(fresh.kind, 'verified');
});

test('a submission whose slot settled without a verdict is only replayed, and its budget stays answerable', async () => {
  const harness = createHarness();
  const { verificationId } = await start(harness);

  harness.provider.throwOnNextCheck = new Error('adapter exploded');
  const first = await submit(
    harness,
    verificationId,
    FIXTURE_RESPONSE,
    'correlation-unknown-first',
    'submission-unknown',
  );
  assert.equal(first.kind, 'retry');
  if (first.kind !== 'retry') return;
  assert.equal(first.reason, 'outcome_unknown');
  const checks = harness.provider.checksFor(verificationId);

  // The slot this submission spent has durably settled without a verdict, so presenting that same
  // reference again is only ever the same bounded answer: nothing is spent, nothing is decided and
  // the provider is not asked again.
  const replay = await submit(
    harness,
    verificationId,
    FIXTURE_RESPONSE,
    'correlation-unknown-replay',
    'submission-unknown',
  );
  assert.equal(replay.kind, 'retry');
  if (replay.kind !== 'retry') return;
  assert.equal(replay.reason, 'outcome_unknown', 'an unknown settlement stays distinct from a pending one');
  assert.equal(harness.provider.checksFor(verificationId), checks);
  assert.equal(
    harness.verifications.reservationsFor(COMPANY, verificationId).length,
    1,
    'the replay took no second slot',
  );
  assert.deepEqual(
    harness.verifications.decisionsFor(COMPANY, verificationId).map((decision) => decision.stage),
    ['verification_reserve', 'verification_settle'],
    'the replay appended no second disposition',
  );

  // The healthy browser is not pinned to that reference: a fresh one is a different submission, and
  // the challenge still has budget, so it takes the next slot and decides the challenge.
  const fresh = await submit(
    harness,
    verificationId,
    FIXTURE_RESPONSE,
    'correlation-unknown-fresh',
    'submission-fresh',
  );
  assert.equal(fresh.kind, 'verified');
  const stored = await harness.verifications.find(COMPANY, verificationId);
  assert.equal(stored?.verification.attempts.used, 2, 'the settled slot stayed spent, and only it was');
});

test('a replay of the submission that matched is the decided challenge, and its slot is never re-applied', async () => {
  const harness = createHarness();
  const { verificationId } = await start(harness);

  const verified = await submit(
    harness,
    verificationId,
    FIXTURE_RESPONSE,
    'correlation-match-first',
    'submission-match',
  );
  assert.equal(verified.kind, 'verified');
  const checks = harness.provider.checksFor(verificationId);

  // The decided challenge is reported as it stands: no slot, no disposition and no provider call,
  // and the gateway's own exact success resume stays the only path that finishes the held turn.
  const replay = await submit(
    harness,
    verificationId,
    FIXTURE_RESPONSE,
    'correlation-match-replay',
    'submission-match',
  );
  assert.equal(replay.kind, 'denied');
  if (replay.kind !== 'denied') return;
  assert.equal(replay.reason, 'verification_not_pending');
  assert.equal(harness.provider.checksFor(verificationId), checks);
  assert.equal(harness.audit.events.length, 1, 'the grant is still exactly one');
  assert.deepEqual(
    harness.verifications.decisionsFor(COMPANY, verificationId).map((decision) => decision.stage),
    ['verification_reserve', 'verification_settle'],
    'the replay appended no second disposition',
  );

  // Nor is the matched slot consumed twice: a direct replay of its completion is the stale
  // reservation an already-answered slot has.
  const reservation = harness.verifications.reservationForSubmission(COMPANY, verificationId, 'submission-match');
  assert.ok(reservation !== undefined, 'the matched submission holds its slot');
  if (reservation === undefined) return;
  assert.equal(reservation.outcome, 'matched');
  const repeated = await harness.verifications.completeAttempt({
    companyId: COMPANY,
    verificationId,
    reservation,
    outcome: 'mismatched',
    completedAt: START,
    policy: POLICY,
  });
  assert.equal(repeated.kind, 'stale_reservation');
});
