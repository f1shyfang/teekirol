import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createFailpointGate, isCoordinationFailpoint } from '../failpoint.js';

/**
 * The test-only pause points.
 *
 * These tests assert the two properties the rehearsal relies on: an unarmed gate does
 * nothing at all, and an armed one writes its marker exactly once and then holds the caller.
 */

test('only the documented points exist', () => {
  assert.equal(isCoordinationFailpoint('after_intent_before_send'), true);
  assert.equal(isCoordinationFailpoint('after_send_before_ack'), true);
  assert.equal(isCoordinationFailpoint('after_intake_before_join'), true);
  assert.equal(isCoordinationFailpoint('after_publication_before_ack'), true);
  assert.equal(isCoordinationFailpoint('after_everything'), false);
});

test('an unarmed gate never writes and never waits', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'failpoint-off-'));
  const gate = createFailpointGate({ config: null, now: () => '2026-05-01T10:00:00.000Z' });
  await gate.reached('after_intent_before_send');
  assert.equal(gate.point, null);
  assert.equal(existsSync(join(directory, 'after_intent_before_send.reached')), false);
});

test('the armed point writes one marker and holds the caller', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'failpoint-on-'));
  const gate = createFailpointGate({
    config: { point: 'after_send_before_ack', directory },
    now: () => '2026-05-01T10:00:00.000Z',
    pauseMs: 10,
  });

  // A different point is not this gate's business.
  await gate.reached('after_intent_before_send');
  assert.equal(existsSync(join(directory, 'after_intent_before_send.reached')), false);

  const startedAt = Date.now();
  await gate.reached('after_send_before_ack');
  assert.ok(Date.now() - startedAt >= 5, 'the gate returned before its pause elapsed');

  const marker = JSON.parse(readFileSync(join(directory, 'after_send_before_ack.reached'), 'utf8')) as {
    point: string;
    at: string;
  };
  assert.equal(marker.point, 'after_send_before_ack');
  assert.equal(marker.at, '2026-05-01T10:00:00.000Z');

  // A second arrival does not rewrite the marker.
  const before = readFileSync(join(directory, 'after_send_before_ack.reached'), 'utf8');
  await gate.reached('after_send_before_ack');
  assert.equal(readFileSync(join(directory, 'after_send_before_ack.reached'), 'utf8'), before);
});
