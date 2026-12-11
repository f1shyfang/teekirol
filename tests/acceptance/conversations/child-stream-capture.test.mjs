import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import {
  DEFAULT_TAIL_CHARS,
  attachChildCapture,
  createChildCapture,
} from './lib/child-stream-capture.mjs';

/**
 * The bounded per-stream capture the mounted lanes scan their children with.
 *
 * **In memory only.** Nothing here starts a process, opens a socket or reads a file: every chunk is a
 * harmless synthetic marker this file invented, so a failing unit can print its own value without
 * disclosing anything. These are the assertions the mounted claim rests on:
 *
 *  * a marker split across a chunk boundary is found, because the scanner keeps one bounded overlap;
 *  * a marker that has fallen out of the retained tail is still found, because every chunk is scanned
 *    as it arrives rather than the suffix at the end;
 *  * a marker divided between the two streams is found in neither, because sentinel detection is per
 *    stream and the streams are never concatenated;
 *  * a multi-byte UTF-8 character split across a chunk boundary decodes to itself, so a match is never
 *    an artefact of replacement characters;
 *  * a fixed output line split across a chunk boundary is found without retaining the history;
 *  * the retained tail stays bounded and is exactly the decoded end of the stream;
 *  * a drain is a fact — both streams ended — and a stream the child does not have drains at once.
 */

const MARKER = 'SYNTHETIC-MARKER-VALUE-0001';

test('a marker split across a chunk boundary is found', () => {
  const capture = createChildCapture({ sentinels: [['marker', MARKER]] });
  // Three chunks, each boundary inside the marker: no single chunk carries it whole.
  for (const piece of ['ordinary output ', 'SYNTHETIC-MARKER', '-VALUE-0001', ' and more output']) {
    capture.push('stdout', Buffer.from(piece, 'utf8'));
  }
  capture.end('stdout');
  assert.equal(capture.matched('stdout'), true);
  assert.equal(capture.matched('stderr'), false);
  assert.equal(capture.ended('stdout'), true);
  assert.deepEqual(capture.matchedLabels('stdout'), ['marker']);
});

test('a marker older than the retained tail is still found', () => {
  const capture = createChildCapture({ sentinels: [['marker', MARKER]], tailChars: 256 });
  capture.push('stdout', Buffer.from(MARKER, 'utf8'));
  capture.push('stdout', Buffer.from('x'.repeat(4_096), 'utf8'));
  capture.end('stdout');
  assert.equal(capture.matched('stdout'), true);
  assert.equal(capture.tail('stdout').includes(MARKER), false);
  assert.ok(capture.tail('stdout').length <= 256);
  assert.equal(capture.bytes('stdout'), MARKER.length + 4_096);
});

test('no match, and a marker divided between distinct streams is found in neither', () => {
  const capture = createChildCapture({ sentinels: [['marker', MARKER]] });
  // Half of the marker ends one stream and the other half begins the other: neither carries it whole.
  capture.push('stdout', Buffer.from(`clean start ${MARKER.slice(0, 12)}`, 'utf8'));
  capture.push('stderr', Buffer.from(`${MARKER.slice(12)} clean end`, 'utf8'));
  capture.end('stdout');
  capture.end('stderr');
  assert.equal(capture.matched('stdout'), false);
  assert.equal(capture.matched('stderr'), false);
  assert.deepEqual(capture.matchedLabels('stdout'), []);
  assert.deepEqual(capture.matchedLabels('stderr'), []);

  const clean = createChildCapture({ sentinels: [['marker', MARKER]], needles: ['reading ready'] });
  for (const piece of ['nothing here', ' and nothing there']) {
    clean.push('stdout', Buffer.from(piece, 'utf8'));
    clean.push('stderr', Buffer.from(piece, 'utf8'));
  }
  clean.end('stdout');
  clean.end('stderr');
  assert.equal(clean.matched('stdout'), false);
  assert.equal(clean.matched('stderr'), false);
  assert.equal(clean.needleFound('stdout', 'reading ready'), false);
  assert.equal(clean.needleFound('stderr', 'reading ready'), false);
});

test('a multi-byte UTF-8 character split across chunks decodes to itself', () => {
  const text = 'café ✓ 日本語 marker: tähti — ready';
  const bytes = Buffer.from(text, 'utf8');
  const capture = createChildCapture({
    sentinels: [['accented marker', 'tähti']],
    needles: ['日本語 marker'],
  });
  // One byte per chunk: every multi-byte character is split at every possible boundary.
  for (let index = 0; index < bytes.length; index += 1) {
    capture.push('stdout', bytes.subarray(index, index + 1));
  }
  capture.end('stdout');
  assert.equal(capture.matched('stdout'), true);
  assert.equal(capture.needleFound('stdout', '日本語 marker'), true);
  assert.equal(capture.tail('stdout'), text);
  assert.equal(capture.tail('stdout').includes('\uFFFD'), false);
  assert.equal(capture.bytes('stdout'), bytes.length);
});

test('a fixed line split across a chunk boundary is found without retaining the history', () => {
  const capture = createChildCapture({ needles: ['conversations api: listening'], tailChars: 32 });
  capture.push('stdout', Buffer.from('conversations api: lis', 'utf8'));
  capture.push('stdout', Buffer.from('tening\n', 'utf8'));
  capture.push('stdout', Buffer.from('y'.repeat(1_024), 'utf8'));
  capture.end('stdout');
  assert.equal(capture.needleFound('stdout', 'conversations api: listening'), true);
  assert.equal(capture.tail('stdout').includes('conversations api: listening'), false);
  assert.ok(capture.tail('stdout').length <= 32);
});

test('a drain is only settled once both streams have ended', async () => {
  const child = { stdout: new PassThrough(), stderr: new PassThrough() };
  const { capture, drained } = attachChildCapture(child, { sentinels: [['marker', MARKER]] });
  child.stdout.write(Buffer.from('SYNTHETIC-', 'utf8'));
  child.stderr.write(Buffer.from('the other stream said nothing', 'utf8'));
  assert.equal(capture.ended('stdout'), false);

  let settled = false;
  const observed = drained.then(() => {
    settled = true;
  });
  child.stdout.end(Buffer.from('MARKER-VALUE-0001\n', 'utf8'));
  child.stderr.end();
  await observed;
  assert.equal(settled, true);
  assert.equal(capture.ended('stdout'), true);
  assert.equal(capture.ended('stderr'), true);
  assert.equal(capture.matched('stdout'), true);
  assert.equal(capture.matched('stderr'), false);
  assert.equal(capture.tail('stdout'), `${MARKER}\n`);

  // A stream the child does not have is already drained and is never invented as one.
  const stdout = new PassThrough();
  const absent = attachChildCapture({ stdout, stderr: null });
  stdout.end(Buffer.from('no stderr at all', 'utf8'));
  await absent.drained;
  assert.equal(absent.capture.ended('stdout'), true);
  assert.equal(absent.capture.tail('stdout'), 'no stderr at all');
  assert.equal(absent.capture.matched('stderr'), false);
});

test('the capture refuses a malformed sentinel and a stream it does not have', () => {
  assert.throws(() => createChildCapture({ sentinels: [['label']] }), TypeError);
  assert.throws(() => createChildCapture({ sentinels: [['label', '']] }), TypeError);
  assert.throws(() => createChildCapture({ sentinels: [['', 'value']] }), TypeError);
  assert.throws(() => createChildCapture({ tailChars: 0 }), TypeError);
  const capture = createChildCapture();
  assert.throws(() => capture.push('stdio', Buffer.from('x')), RangeError);
  assert.equal(capture.tail('stdout'), '');
  assert.equal(DEFAULT_TAIL_CHARS, 8 * 1024);
});
