import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import {
  DEFAULT_TAIL_CHARS,
  attachChildCapture,
  captureIsComplete,
  createChildCapture,
  stopCapturedChild,
} from './lib/child-stream-capture.mjs';

/**
 * The bounded per-stream capture the mounted lanes scan their children with.
 *
 * **In memory only.** Nothing here starts a process, opens a socket or reads a file: every chunk is a
 * harmless synthetic marker this file invented, resolve waits are injected already-settled promises and
 * the only child any control touches is an object with a `kill` that records its argument, so a failing
 * unit can print its own value without disclosing anything and no helper here reaches a live system.
 * These are the assertions the mounted claim rests on:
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
 *  * a drain is a fact — both streams ended — and a stream the child does not have drains at once;
 *  * only a clean readable end makes a capture complete: an error and a close before that end are
 *    recorded incomplete without the error being kept, an error that follows a clean end while the child
 *    is still open invalidates that end, an absent pipe stays neutral, and the child's own close is a
 *    separate fact rather than one this module invents;
 *  * the bounded shutdown reports what it confirmed — a clean close, a close whose streams were not
 *    clean, a close whose drain was never confirmed, and no close at all inside either bound — with
 *    injected immediate waits and no live call, and a bound that expired is never turned into a
 *    completion by a field that changed afterwards.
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

/** The one synthetic text an in-memory stream error carries, and the capture must never hold. */
const ERROR_TEXT = 'SYNTHETIC-STREAM-ERROR-0001';

test('a stream that errors is incomplete, and the error itself is not part of the capture', async () => {
  const child = { stdout: new PassThrough(), stderr: new PassThrough() };
  const { capture, drained } = attachChildCapture(child, { sentinels: [['marker', MARKER]] });
  child.stdout.write(Buffer.from('ordinary output\n', 'utf8'));
  child.stderr.write(Buffer.from('ordinary warning\n', 'utf8'));
  // The error ends the stream without ending its readable side: that is not a clean EOF.
  child.stderr.destroy(new Error(ERROR_TEXT));
  child.stdout.end();
  await drained;
  assert.equal(capture.ended('stderr'), true);
  assert.equal(capture.complete('stderr'), false);
  assert.equal(capture.complete('stdout'), true);
  assert.equal(captureIsComplete({ code: 1, capture }), false);
  // Only the text the stream delivered is kept: the error's own message never reaches the capture.
  assert.equal(capture.tail('stderr'), 'ordinary warning\n');
  assert.equal(capture.tail('stderr').includes(ERROR_TEXT), false);
  assert.equal(capture.matched('stderr'), false);
});

test('a pipe error before the child closes invalidates a clean end that already arrived', async () => {
  // `autoDestroy` off keeps each pipe alive after its readable side ended, which is the state a late pipe
  // error lands in: the end arrived first, the error second, and the child has still not closed.
  const stdout = new PassThrough({ autoDestroy: false });
  const stderr = new PassThrough({ autoDestroy: false });
  const { capture, drained } = attachChildCapture({ stdout, stderr }, { sentinels: [['marker', MARKER]] });
  stdout.write(Buffer.from('a clean line\n', 'utf8'));
  stderr.write(Buffer.from('a clean warning\n', 'utf8'));
  stdout.end();
  stderr.end();
  await drained;
  // Both clean ends are provisional: they become a complete capture only against the child's own close.
  assert.equal(capture.complete('stdout'), true);
  assert.equal(captureIsComplete({ code: undefined, capture }), false);
  // The error comes after that clean end and before the child's close, so it contradicts the end. A
  // stream delivers its error on its own next tick, which its `close` follows here in memory alone.
  const pipeClosed = new Promise((settle) => stdout.once('close', settle));
  stdout.destroy(new Error(ERROR_TEXT));
  await pipeClosed;
  assert.equal(capture.ended('stdout'), true);
  assert.equal(capture.complete('stdout'), false);
  assert.equal(capture.complete('stderr'), true);
  assert.equal(captureIsComplete({ code: 0, capture }), false);
  // What the pipe did deliver is still the whole of what is kept: the error is not.
  assert.equal(capture.tail('stdout'), 'a clean line\n');
  assert.equal(capture.tail('stdout').includes(ERROR_TEXT), false);
  assert.equal(capture.matched('stdout'), false);
});

test('a pipe closed before its readable end is incomplete rather than drained', async () => {
  const child = { stdout: new PassThrough(), stderr: new PassThrough() };
  const { capture, drained } = attachChildCapture(child, { sentinels: [['marker', MARKER]] });
  child.stdout.write(Buffer.from('a partial line\n', 'utf8'));
  child.stderr.end();
  // Destroying a stream closes it without ever ending its readable side.
  child.stdout.destroy();
  await drained;
  assert.equal(capture.ended('stdout'), true);
  assert.equal(capture.complete('stdout'), false);
  assert.equal(capture.complete('stderr'), true);
  assert.equal(capture.tail('stdout'), 'a partial line\n');
  assert.equal(captureIsComplete({ code: 0, capture }), false);
});

test('an absent pipe is neutral, and completeness also needs the child to have closed', async () => {
  const stdout = new PassThrough();
  const absent = attachChildCapture({ stdout, stderr: null });
  // The stream the child does not have is neither invented nor counted as an incomplete one.
  assert.equal(absent.capture.ended('stderr'), true);
  assert.equal(absent.capture.complete('stderr'), true);
  assert.equal(absent.capture.complete('stdout'), false);
  assert.equal(captureIsComplete({ code: 0, capture: absent.capture }), false);
  stdout.end(Buffer.from('only stdout here\n', 'utf8'));
  await absent.drained;
  assert.equal(absent.capture.complete('stdout'), true);
  assert.equal(absent.capture.tail('stderr'), '');
  // A whole capture says nothing about the process: its own close is a separate fact, not invented here.
  assert.equal(captureIsComplete({ code: 0, capture: absent.capture }), true);
  assert.equal(captureIsComplete({ code: undefined, capture: absent.capture }), false);
  assert.equal(captureIsComplete(null), false);
});

/** One child state as the driver's own capture leaves it, with a kill record instead of a process. */
function shutdownState({ code, exited, capture }) {
  const kills = [];
  return { kills, state: { code, exited, capture, child: { kill: (signal) => kills.push(signal) } } };
}

/** One capture whose two streams both reached a clean readable end. */
function cleanCapture() {
  const capture = createChildCapture();
  capture.push('stdout', Buffer.from('clean output\n', 'utf8'));
  capture.push('stderr', Buffer.from('clean warning\n', 'utf8'));
  capture.end('stdout');
  capture.end('stderr');
  return capture;
}

/** One capture whose stderr closed before its readable end, everything else being clean. */
function incompleteCapture() {
  const capture = createChildCapture();
  capture.push('stdout', Buffer.from('clean output\n', 'utf8'));
  capture.push('stderr', Buffer.from('interrupted\n', 'utf8'));
  capture.end('stdout');
  capture.endedIncomplete('stderr');
  return capture;
}

test('the bounded shutdown reports what it confirmed, never what it hoped', async () => {
  // Both bounds are injected and already settled, so nothing here waits, spawns or signals anything.
  const immediate = () => ({ promise: Promise.resolve(null), clear: () => {} });

  const clean = shutdownState({
    code: 0,
    exited: Promise.resolve({ code: 0, signal: null }),
    capture: cleanCapture(),
  });
  assert.deepEqual(
    await stopCapturedChild(clean.state, { delay: immediate }),
    { closed: true, complete: true },
  );
  // A child that closed by itself is never signalled on the way out.
  assert.deepEqual(clean.kills, []);

  const early = shutdownState({
    code: 0,
    exited: Promise.resolve({ code: 0, signal: null }),
    capture: incompleteCapture(),
  });
  assert.deepEqual(
    await stopCapturedChild(early.state, { delay: immediate }),
    { closed: true, complete: false },
  );
  assert.deepEqual(early.kills, []);

  // The child's own close is recorded, but no settled drain ever arrives: the close is reported, the
  // capture is not complete, and nothing is signalled to a child that had already closed.
  const undrained = shutdownState({
    code: 0,
    exited: new Promise(() => {}),
    capture: cleanCapture(),
  });
  assert.deepEqual(
    await stopCapturedChild(undrained.state, { delay: immediate }),
    { closed: true, complete: false },
  );
  assert.deepEqual(undrained.kills, []);

  // Neither bound is answered: TERM, then KILL, and a result that confirms nothing.
  const hanging = shutdownState({
    code: undefined,
    exited: new Promise(() => {}),
    capture: createChildCapture(),
  });
  assert.deepEqual(
    await stopCapturedChild(hanging.state, { delay: immediate }),
    { closed: false, complete: false },
  );
  assert.deepEqual(hanging.kills, ['SIGTERM', 'SIGKILL']);

  // Both bounds expire and a field changes afterwards: the close that field records is reported, and a
  // clean capture behind it is still not a completion — a timeout is never turned into one by the state.
  const late = shutdownState({
    code: undefined,
    exited: new Promise(() => {}),
    capture: cleanCapture(),
  });
  const lateBound = () => ({
    promise: Promise.resolve(null).then(() => {
      late.state.code = 0;
      return null;
    }),
    clear: () => {},
  });
  assert.deepEqual(
    await stopCapturedChild(late.state, { delay: lateBound }),
    { closed: true, complete: false },
  );
  assert.deepEqual(late.kills, ['SIGTERM', 'SIGKILL']);

  // Nothing to stop is nothing confirmed, rather than a success by omission.
  assert.deepEqual(
    await stopCapturedChild(null, { delay: immediate }),
    { closed: false, complete: false },
  );
});
