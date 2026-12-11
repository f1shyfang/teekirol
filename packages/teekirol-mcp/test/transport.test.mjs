/**
 * Deterministic tests for the package-owned pipe transport.
 *
 * The transport and CLI sources are TypeScript, so every case first bundles the
 * source it exercises with `esbuild` into a fresh temporary directory and
 * imports that ephemeral module. Nothing is written into the package tree.
 *
 * The streams are controlled by the test: a paused readable supplies input, a
 * small writable exposes the write callback and the `drain` event separately,
 * and the transport's clock seam is a manual monotonic clock. No wall clock, no
 * real pipes and no timers leak into the assertions.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { build } from 'esbuild';

const packageRoot = fileURLToPath(new URL('..', import.meta.url));

const MODERN_REVISION = '2026-07-28';
const LEGACY_REVISION = '2025-11-25';
const PROTOCOL_VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';
const SUBSCRIPTION_ID_KEY = 'io.modelcontextprotocol/subscriptionId';
const SERVER_INFO_KEY = 'io.modelcontextprotocol/serverInfo';
const TOOL_NAMES = [
  'teekirol_find_docs',
  'teekirol_read_doc',
  'teekirol_get_operation',
  'teekirol_read_fixture',
];

let workDir;
let transportSource;
let cliSource;

/** Bundles one TypeScript source into the temporary directory and imports it. */
async function bundleSource(entry, name) {
  const outfile = join(workDir, `${name}.mjs`);
  await build({
    entryPoints: [join(packageRoot, 'src', entry)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outfile,
    logLevel: 'silent',
  });
  return import(pathToFileURL(outfile).href);
}

before(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'teekirol-mcp-transport-'));
  [transportSource, cliSource] = await Promise.all([
    bundleSource('transport.ts', 'transport'),
    bundleSource('main.ts', 'main'),
  ]);
});

after(async () => {
  await rm(workDir, { recursive: true, force: true });
});

// --- deterministic seams ----------------------------------------------------

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Lets the SDK's own microtask chain settle between chunks. */
async function settle(ticks = 3) {
  for (let tick = 0; tick < ticks; tick += 1) await flush();
}

/** Manual monotonic clock: time only moves when a test says so. */
function manualClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const clock = {
    now: () => now,
    setTimer(delayMs, run) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { at: now + delayMs, run });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
  };
  const advance = (ms) => {
    const target = now + ms;
    for (;;) {
      let due = null;
      for (const [id, timer] of timers) {
        if (timer.at <= target && (due === null || timer.at < due.timer.at)) due = { id, timer };
      }
      if (due === null) break;
      timers.delete(due.id);
      now = due.timer.at;
      due.timer.run();
    }
    now = target;
  };
  return { clock, advance, pendingTimers: () => timers.size };
}

/**
 * A writable whose callback and `drain` the test fires by hand, in either order,
 * plus a `synchronous` mode that runs both while `write` is still returning.
 * `trackBuffer` makes `writableLength` behave like Node's own buffer: a chunk
 * counts until its callback flushes it, and `emitError: false` reports a failed
 * write through its callback alone, with no stream event at all.
 */
class ControlledOutput extends EventEmitter {
  constructor(options = {}) {
    super();
    this.accepted = options.accepted ?? true;
    this.synchronous = options.synchronous ?? false;
    this.writableLength = options.writableLength ?? 0;
    this.trackBuffer = options.trackBuffer ?? false;
    this.emitError = options.emitError ?? true;
    this.writes = [];
    this.trace = [];
    this.reentered = 0;
    this.destroyed = false;
    this.inWrite = false;
  }

  get frames() {
    return this.writes.map((entry) => entry.chunk);
  }

  get messages() {
    const text = Buffer.concat(this.frames).toString('utf8');
    return text
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line));
  }

  write(chunk, callback) {
    if (this.inWrite) this.reentered += 1;
    const entry = { chunk: Buffer.from(chunk), completed: false };
    if (this.trackBuffer) this.writableLength += entry.chunk.length;
    entry.complete = () => {
      if (entry.completed) return;
      entry.completed = true;
      if (this.trackBuffer) this.writableLength -= entry.chunk.length;
      this.trace.push('callback');
      if (typeof callback === 'function') callback();
    };
    entry.drain = () => {
      this.trace.push('drain');
      this.emit('drain');
    };
    entry.fail = (error) => {
      if (entry.completed) return;
      entry.completed = true;
      if (this.trackBuffer) this.writableLength -= entry.chunk.length;
      this.trace.push('failure');
      if (typeof callback === 'function') callback(error);
      // Node reports the failed write to the callback first and emits the
      // stream's own 'error' event on its next tick; a suppressed error never
      // reaches the stream at all.
      if (this.emitError) process.nextTick(() => this.emit('error', error));
    };
    this.trace.push('write');
    this.writes.push(entry);
    this.inWrite = true;
    try {
      if (this.synchronous) {
        entry.complete();
        entry.drain();
      }
      return this.accepted;
    } finally {
      this.inWrite = false;
      this.trace.push('return');
    }
  }

  end() {
    this.destroyed = true;
  }

  destroy() {
    this.destroyed = true;
  }
}

/** Runs a write promise to completion without ever leaving a rejection loose. */
function settleWrite(promise) {
  const outcome = { state: 'pending', value: undefined };
  promise.then(
    (value) => {
      outcome.state = 'resolved';
      outcome.value = value;
    },
    (error) => {
      outcome.state = 'rejected';
      outcome.value = error;
    },
  );
  return outcome;
}

function createHarness(options = {}) {
  const stdin = new Readable({ read() {} });
  const stdout = new ControlledOutput({ synchronous: true, ...options });
  const { clock, advance, pendingTimers } = manualClock();
  const diagnostics = [];
  const delivered = [];
  let closed = 0;
  const transport = transportSource.createPipeTransport({
    stdin,
    stdout,
    clock,
    onDiagnostic: (code) => diagnostics.push(code),
    onClosed: () => {
      closed += 1;
    },
  });
  transport.onmessage = (message) => delivered.push(message);
  return {
    stdin,
    stdout,
    clock,
    advance,
    pendingTimers,
    diagnostics,
    delivered,
    transport,
    closedCount: () => closed,
  };
}

// --- wire helpers -----------------------------------------------------------

function envelope(version = MODERN_REVISION) {
  return { _meta: { [PROTOCOL_VERSION_KEY]: version, [CLIENT_CAPABILITIES_KEY]: {} } };
}

function request(id, method, params) {
  return { jsonrpc: '2.0', id, method, ...(params !== undefined && { params }) };
}

function notification(method, params) {
  return { jsonrpc: '2.0', method, ...(params !== undefined && { params }) };
}

function cancellation(id) {
  return notification('notifications/cancelled', { requestId: id });
}

function legacyInitialize(id, protocolVersion = LEGACY_REVISION) {
  return request(id, 'initialize', {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: 'transport-test', version: '1.0.0' },
  });
}

function encode(...frames) {
  return Buffer.from(frames.map((frame) => `${JSON.stringify(frame)}\n`).join(''));
}

function lineLength(frame) {
  return Buffer.byteLength(`${JSON.stringify(frame)}\n`);
}

function result(id, value) {
  return { jsonrpc: '2.0', id, result: value };
}

// --- admission --------------------------------------------------------------

test('admits one active plus eight queued, leaves the next line undecoded', async () => {
  const harness = createHarness();
  await harness.transport.start();

  const frames = Array.from({ length: 10 }, (_, index) =>
    request(index + 1, 'tools/list', envelope()),
  );
  harness.stdin.push(encode(...frames));
  await flush();

  assert.deepEqual(
    harness.delivered.map((message) => message.id),
    [1],
    'only the first request is dispatched',
  );
  assert.deepEqual(harness.transport.snapshot(), {
    era: 'modern',
    queued: 8,
    active: 1,
    outstandingBytes: 0,
    reservedBytes: 0,
    inputBytes: lineLength(frames[9]),
    initialized: false,
    paused: true,
    closed: false,
  });
  assert.equal(harness.stdin.isPaused(), true);
  assert.deepEqual(
    harness.delivered.map((message) => message.id),
    [1],
    'the successor line stays undecoded at capacity',
  );

  const served = [];
  for (let id = 1; id <= 10; id += 1) {
    assert.equal(harness.transport.snapshot().active, id);
    const write = settleWrite(harness.transport.send(result(id, { tools: [] })));
    await flush();
    assert.equal(write.state, 'resolved');
    served.push(id);
    await flush();
  }

  assert.deepEqual(served, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'requests are served FIFO');
  assert.deepEqual(
    harness.stdout.messages.map((message) => message.id),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  );
  assert.equal(harness.delivered.length, 10);
  assert.deepEqual(harness.transport.snapshot(), {
    era: 'modern',
    queued: 0,
    active: null,
    outstandingBytes: 0,
    reservedBytes: 0,
    inputBytes: 0,
    initialized: false,
    paused: false,
    closed: false,
  });

  await harness.transport.close();
  const closed = harness.transport.snapshot();
  assert.deepEqual(closed, {
    era: 'modern',
    queued: 0,
    active: null,
    outstandingBytes: 0,
    reservedBytes: 0,
    inputBytes: 0,
    initialized: false,
    paused: false,
    closed: true,
  });
  assert.equal(harness.stdout.listenerCount('drain'), 0, 'no writer listener survives');
  assert.equal(harness.stdout.listenerCount('error'), 0);
  assert.equal(harness.stdin.listenerCount('readable'), 0);
  assert.equal(harness.pendingTimers(), 0);
  assert.equal(harness.closedCount(), 1);
});

test('returning from onmessage is not completion and an unmatched reply is dropped', async () => {
  const harness = createHarness();
  await harness.transport.start();
  harness.stdin.push(encode(request(1, 'tools/list', envelope())));
  await flush();

  assert.equal(harness.delivered.length, 1);
  assert.equal(harness.stdout.writes.length, 0, 'nothing is written before a completion');
  assert.equal(harness.transport.snapshot().active, 1);

  const stray = settleWrite(harness.transport.send(result(99, { tools: [] })));
  await flush();
  assert.equal(stray.state, 'resolved');
  assert.equal(harness.stdout.writes.length, 0, 'an unmatched id is not written');
  assert.equal(harness.transport.snapshot().active, 1, 'the slot is still held');

  const matched = settleWrite(harness.transport.send(result(1, { tools: [] })));
  await flush();
  assert.equal(matched.state, 'resolved');
  assert.equal(harness.stdout.writes.length, 1);
  assert.equal(harness.transport.snapshot().active, null);
});

// --- writer -----------------------------------------------------------------

test('reserves the whole frame and writes it one bounded slice at a time', async () => {
  const harness = createHarness({ synchronous: false });
  await harness.transport.start();
  harness.stdin.push(encode(request(1, 'tools/list', envelope())));
  await flush();

  const message = result(1, { tools: [], pad: 'x'.repeat(9000) });
  const expected = Buffer.byteLength(JSON.stringify(message)) + 1;
  const write = settleWrite(harness.transport.send(message));
  await flush();

  assert.equal(write.state, 'pending');
  assert.equal(harness.stdout.writes.length, 1, 'exactly one slice is in flight');
  assert.ok(harness.stdout.frames[0].length <= transportSource.WRITE_SLICE_BYTES);
  assert.equal(harness.transport.snapshot().reservedBytes, expected);
  assert.equal(harness.transport.snapshot().outstandingBytes, expected);

  harness.stdout.writes[0].complete();
  await flush();
  assert.equal(harness.stdout.writes.length, 2, 'the next slice waits for the callback');

  while (write.state === 'pending') {
    const open = harness.stdout.writes.at(-1);
    open.complete();
    await flush();
  }

  assert.equal(write.state, 'resolved');
  const total = harness.stdout.frames.reduce((sum, chunk) => sum + chunk.length, 0);
  assert.equal(total, expected);
  assert.equal(harness.transport.snapshot().reservedBytes, 0);
  assert.equal(harness.stdout.reentered, 0);
});

test('trims slices to the credit above the whole frame and closes a frame with no room', async () => {
  const max = transportSource.MAX_OUTPUT_BYTES;
  const harness = createHarness({ synchronous: false, trackBuffer: true });
  await harness.transport.start();
  harness.stdin.push(encode(request(1, 'tools/list', envelope())));
  await flush();

  const message = result(1, { tools: [], pad: 'x'.repeat(9000) });
  const size = Buffer.byteLength(JSON.stringify(message)) + 1;
  // The budget still holds the whole frame plus 1000 bytes of Node's buffer,
  // so a full 4096-byte slice would carry the retained total past the limit.
  harness.stdout.writableLength = max - size - 1000;
  const write = settleWrite(harness.transport.send(message));
  await flush();

  assert.equal(write.state, 'pending');
  let slices = 0;
  while (write.state === 'pending') {
    const chunk = harness.stdout.frames.at(-1);
    const outstanding = harness.transport.snapshot().outstandingBytes;
    assert.ok(chunk.length <= transportSource.WRITE_SLICE_BYTES, 'no write exceeds a slice');
    assert.ok(chunk.length <= 1000, 'the slice fits the credit left above the frame');
    assert.ok(outstanding <= max, `outstanding ${outstanding} stays inside the budget`);
    assert.equal(harness.transport.snapshot().reservedBytes, size, 'the frame stays reserved');
    slices += 1;
    harness.stdout.writes.at(-1).complete();
    await flush();
  }

  assert.equal(write.state, 'resolved');
  assert.equal(
    slices,
    Math.ceil(size / 1000),
    'the frame is written one credit-wide slice at a time',
  );
  const total = harness.stdout.frames.reduce((sum, chunk) => sum + chunk.length, 0);
  assert.equal(total, size, 'the frame keeps every protocol byte');
  assert.equal(harness.stdout.reentered, 0);
  assert.equal(harness.transport.snapshot().reservedBytes, 0);
  assert.ok(harness.transport.snapshot().outstandingBytes <= max);

  const refused = async (writableLength, label) => {
    const closed = createHarness({ synchronous: false, trackBuffer: true });
    await closed.transport.start();
    closed.stdin.push(encode(request(1, 'tools/list', envelope())));
    await flush();
    closed.stdout.writableLength = writableLength;
    const rejected = settleWrite(closed.transport.send(message));
    await flush();
    assert.equal(rejected.state, 'rejected', label);
    assert.equal(closed.stdout.writes.length, 0, `${label}: no oversized write starts`);
    assert.ok(closed.transport.snapshot().outstandingBytes <= max, label);
    assert.equal(closed.transport.isClosed, true, label);
    assert.deepEqual(closed.diagnostics, ['TRANSPORT_FAILURE'], label);
  };

  await refused(max - size, 'an exact fit leaves no room for the first byte');
  await refused(max, 'a frame above the budget is refused');
});

test('refuses an oversized payload before serializing it and keeps bounded frames exact', async () => {
  const max = transportSource.MAX_OUTPUT_BYTES;
  const harness = createHarness();
  await harness.transport.start();
  harness.stdin.push(encode(request(1, 'tools/list', envelope())));
  await flush();

  // `toJSON` runs only when a frame is actually serialized, so an untouched
  // counter proves the size preflight refused the payload before the minified
  // frame and its Buffer were built.
  let serialized = 0;
  const oversized = {
    jsonrpc: '2.0',
    id: 1,
    result: { tools: [], pad: 'x'.repeat(max) },
    toJSON() {
      serialized += 1;
      return { jsonrpc: '2.0', id: 1, result: { tools: [] } };
    },
  };
  const refused = settleWrite(harness.transport.send(oversized));
  await flush();
  assert.equal(refused.state, 'rejected');
  assert.equal(serialized, 0, 'no oversized frame is assembled');
  assert.equal(harness.stdout.writes.length, 0);
  assert.equal(harness.transport.isClosed, true);
  assert.deepEqual(harness.diagnostics, ['TRANSPORT_FAILURE']);

  // A large ordinary ID and a catalog-sized reply still travel as one bounded
  // frame, with every protocol byte unchanged.
  const large = createHarness();
  await large.transport.start();
  const id = 'i'.repeat(100000);
  large.stdin.push(encode(request(id, 'tools/list', envelope())));
  await flush();
  assert.equal(large.transport.snapshot().active, id, 'the large ordinary id is dispatched');
  const message = result(id, { tools: TOOL_NAMES.map((name) => ({ name })) });
  const written = settleWrite(large.transport.send(message));
  await flush();
  assert.equal(written.state, 'resolved');
  const frame = Buffer.concat(large.stdout.frames);
  assert.equal(frame.length, Buffer.byteLength(JSON.stringify(message)) + 1);
  assert.equal(frame.toString('utf8'), `${JSON.stringify(message)}\n`);
  assert.deepEqual(large.stdout.messages.at(-1), message);
  assert.equal(large.stdout.reentered, 0);
  assert.equal(large.transport.snapshot().reservedBytes, 0);
  await large.transport.close();
});

test('sizes every escaped field exactly and still refuses the frame at the budget', async () => {
  const max = transportSource.MAX_OUTPUT_BYTES;
  // Escape-bearing members make a raw byte count short of the real encoding,
  // and the member keys make a key-plus-four floor long of it. Each bounded
  // field is measured with its own encoding, so this frame is sized exactly a
  // few bytes under the budget and accepted instead of refused.
  const members = {};
  for (let index = 0; index < 512; index += 1) {
    members[`m${index}`] = `q"uote\n\ttab\\slash \u00fcn\u00efcode ${index}`;
  }
  const headroom = 8;
  const skeleton = result(1, { tools: [], members, pad: '' });
  const pad = 'x'.repeat(max - headroom - (Buffer.byteLength(JSON.stringify(skeleton)) + 1));
  const message = result(1, { tools: [], members, pad });
  const exact = Buffer.byteLength(JSON.stringify(message)) + 1;
  assert.equal(exact, max - headroom, 'the frame sits a few bytes under the budget');

  const harness = createHarness({ synchronous: false, trackBuffer: true });
  await harness.transport.start();
  harness.stdin.push(encode(request(1, 'tools/list', envelope())));
  await flush();

  const write = settleWrite(harness.transport.send(message));
  await flush();
  assert.equal(write.state, 'pending', 'the near-limit frame is accepted, not refused');
  assert.equal(harness.transport.isClosed, false);
  assert.equal(harness.transport.snapshot().reservedBytes, exact, 'the whole frame is reserved');
  assert.equal(harness.stdout.frames[0].length, headroom, 'the slice fills the credit above the frame');

  // Every slice fits the credit Node has left, and Node's own buffer never
  // carries the retained total past the budget.
  for (let slice = 0; slice < 16; slice += 1) {
    assert.ok(harness.stdout.writableLength <= max - exact, 'the buffered chunk fits the credit left');
    assert.ok(harness.transport.snapshot().outstandingBytes <= max);
    assert.equal(harness.transport.snapshot().reservedBytes, exact, 'the frame stays reserved');
    harness.stdout.writes.at(-1).complete();
    await flush();
    assert.equal(harness.stdout.frames.at(-1).length, headroom, 'the credit returns with the callback');
  }

  await harness.transport.close();
  await flush();
  assert.equal(write.state, 'rejected', 'the closed writer rejects its pending frame');

  // The same frame eight bytes longer sits exactly at the budget: the exact
  // preflight refuses it before any slice starts.
  const over = createHarness({ synchronous: false, trackBuffer: true });
  await over.transport.start();
  over.stdin.push(encode(request(1, 'tools/list', envelope())));
  await flush();
  const refused = settleWrite(over.transport.send(result(1, { tools: [], members, pad: `${pad}xxxxxxxx` })));
  await flush();
  assert.equal(refused.state, 'rejected', 'a frame at the budget is refused');
  assert.equal(over.stdout.writes.length, 0, 'no oversized write starts');
  assert.equal(over.transport.isClosed, true);
  assert.deepEqual(over.diagnostics, ['TRANSPORT_FAILURE']);
  assert.equal(over.pendingTimers(), 0);
});

test('waits for the callback and a required drain in both orders', async () => {
  const callbackFirst = createHarness({ accepted: false, synchronous: false });
  await callbackFirst.transport.start();
  callbackFirst.stdin.push(encode(request(1, 'tools/list', envelope())));
  await flush();
  const firstWrite = settleWrite(callbackFirst.transport.send(result(1, { tools: [] })));
  await flush();

  callbackFirst.stdout.writes[0].complete();
  await flush();
  assert.equal(firstWrite.state, 'pending', 'an unaccepted write still waits for drain');
  assert.equal(callbackFirst.stdout.writes.length, 1);
  assert.equal(callbackFirst.transport.snapshot().active, 1);

  callbackFirst.stdout.writes[0].drain();
  await flush();
  assert.equal(firstWrite.state, 'resolved');
  assert.equal(callbackFirst.transport.snapshot().active, null);
  assert.equal(callbackFirst.transport.snapshot().reservedBytes, 0);

  const drainFirst = createHarness({ accepted: false, synchronous: false });
  await drainFirst.transport.start();
  drainFirst.stdin.push(encode(request(1, 'tools/list', envelope())));
  await flush();
  const secondWrite = settleWrite(drainFirst.transport.send(result(1, { tools: [] })));
  await flush();

  drainFirst.stdout.writes[0].drain();
  await flush();
  assert.equal(secondWrite.state, 'pending', 'drain alone does not settle a slice');
  assert.equal(drainFirst.transport.snapshot().reservedBytes > 0, true);

  drainFirst.stdout.writes[0].complete();
  await flush();
  assert.equal(secondWrite.state, 'resolved');
  assert.equal(drainFirst.transport.snapshot().reservedBytes, 0);
});

test('never settles a slice while write is returning', async () => {
  const harness = createHarness();
  await harness.transport.start();
  harness.stdin.push(encode(request(1, 'tools/list', envelope())));
  await flush();

  const message = result(1, { tools: [], pad: 'x'.repeat(8000) });
  const write = settleWrite(harness.transport.send(message));
  await flush();

  assert.equal(write.state, 'resolved');
  assert.equal(harness.stdout.reentered, 0, 'no write starts before the previous call returns');
  assert.deepEqual(harness.stdout.trace.slice(0, 8), [
    'write',
    'callback',
    'drain',
    'return',
    'write',
    'callback',
    'drain',
    'return',
  ]);
  assert.ok(harness.stdout.writes.length >= 2);

  const unaccepted = createHarness({ synchronous: true, accepted: false });
  await unaccepted.transport.start();
  unaccepted.stdin.push(encode(request(1, 'tools/list', envelope())));
  await flush();
  const held = settleWrite(unaccepted.transport.send(result(1, { tools: [] })));
  await flush();
  assert.equal(held.state, 'pending', 'a drain seen during write cannot satisfy it');
  assert.equal(unaccepted.stdout.writes.length, 1);

  unaccepted.stdout.writes[0].drain();
  await flush();
  assert.equal(held.state, 'resolved');
  assert.equal(unaccepted.stdout.reentered, 0);
});

test('closes exactly at 500 ms of no progress and resets on real progress', async () => {
  const stalled = createHarness({ synchronous: false });
  await stalled.transport.start();
  stalled.stdin.push(encode(request(1, 'tools/list', envelope())));
  await flush();
  const write = settleWrite(stalled.transport.send(result(1, { tools: [] })));
  await flush();

  stalled.advance(499);
  assert.equal(stalled.transport.isClosed, false);
  assert.deepEqual(stalled.diagnostics, []);
  stalled.advance(1);
  assert.equal(stalled.transport.isClosed, true);
  assert.deepEqual(stalled.diagnostics, ['TRANSPORT_FAILURE']);
  await flush();
  assert.equal(write.state, 'rejected');
  stalled.advance(2000);
  assert.deepEqual(stalled.diagnostics, ['TRANSPORT_FAILURE'], 'the deadline reports once');

  const progressing = createHarness({ synchronous: false });
  await progressing.transport.start();
  progressing.stdin.push(encode(request(1, 'tools/list', envelope())));
  await flush();
  const slow = settleWrite(
    progressing.transport.send(result(1, { tools: [], pad: 'x'.repeat(8000) })),
  );
  await flush();
  assert.equal(progressing.stdout.writes.length, 1);

  progressing.advance(300);
  assert.equal(progressing.transport.isClosed, false);
  progressing.stdout.writes[0].complete();
  await flush();
  assert.equal(progressing.stdout.writes.length, 2);

  progressing.advance(300);
  assert.equal(progressing.transport.isClosed, false, 'progress restarted the deadline');
  progressing.advance(199);
  assert.equal(progressing.transport.isClosed, false);
  assert.deepEqual(progressing.diagnostics, []);
  progressing.advance(1);
  assert.equal(progressing.transport.isClosed, true);
  assert.deepEqual(progressing.diagnostics, ['TRANSPORT_FAILURE']);
  await flush();
  assert.equal(slow.state, 'rejected');
});

test('a post-EOF write callback cannot revive work', async () => {
  const harness = createHarness({ synchronous: false });
  await harness.transport.start();
  harness.stdin.push(encode(request(1, 'tools/list', envelope())));
  await flush();
  const write = settleWrite(
    harness.transport.send(result(1, { tools: [], pad: 'x'.repeat(8000) })),
  );
  await flush();
  assert.equal(harness.stdout.writes.length, 1);

  harness.stdin.push(null);
  await flush();
  assert.equal(harness.transport.isClosed, true);
  assert.equal(harness.closedCount(), 1);
  assert.deepEqual(harness.diagnostics, [], 'EOF is silent');
  await flush();
  assert.equal(write.state, 'rejected', 'a pending frame genuinely rejects');

  harness.stdout.writes[0].complete();
  harness.stdout.writes[0].drain();
  await flush();
  assert.equal(harness.stdout.writes.length, 1, 'no slice is issued after teardown');
  assert.deepEqual(harness.transport.snapshot(), {
    era: 'modern',
    queued: 0,
    active: null,
    outstandingBytes: 0,
    reservedBytes: 0,
    inputBytes: 0,
    initialized: false,
    paused: false,
    closed: true,
  });
  assert.equal(harness.pendingTimers(), 0);
});

test('a failed slice waits for the stream error event before teardown', async () => {
  const harness = createHarness({ synchronous: false });
  await harness.transport.start();
  harness.stdin.push(encode(request(1, 'tools/list', envelope())));
  await flush();
  const write = settleWrite(harness.transport.send(result(1, { tools: [] })));
  await flush();
  assert.equal(harness.stdout.writes.length, 1);

  const failure = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  harness.stdout.writes[0].fail(failure);
  await flush();

  // A teardown from inside the callback would have removed the only 'error'
  // listener before Node emitted the event, which a real stdout raises as an
  // unhandled exception. The deferred close leaves the listener in place for
  // that one event and still settles everything else the same turn.
  assert.equal(harness.transport.isClosed, true);
  assert.equal(write.state, 'rejected', 'the pending frame genuinely rejects');
  assert.ok(write.value instanceof Error);
  assert.deepEqual(harness.diagnostics, ['TRANSPORT_FAILURE'], 'one fixed diagnostic');
  assert.equal(harness.closedCount(), 1);
  assert.equal(harness.stdout.listenerCount('error'), 0, 'the error listener is gone');
  assert.equal(harness.stdout.listenerCount('drain'), 0, 'the drain listener is gone');
  assert.equal(harness.stdin.listenerCount('readable'), 0);
  assert.equal(harness.pendingTimers(), 0);
  assert.deepEqual(harness.transport.snapshot(), {
    era: 'modern',
    queued: 0,
    active: null,
    outstandingBytes: 0,
    reservedBytes: 0,
    inputBytes: 0,
    initialized: false,
    paused: false,
    closed: true,
  });
  assert.equal(harness.stdout.writes.length, 1, 'no slice is issued after the failure');
});

test('a callback-only write failure removes its stdout error guard', async () => {
  // This output reports the failed write through the callback and never emits
  // the stream's own 'error', so the one-shot guard would stay on the stream.
  const harness = createHarness({ synchronous: false, emitError: false });
  await harness.transport.start();
  harness.stdin.push(encode(request(1, 'tools/list', envelope())));
  await flush();
  const write = settleWrite(harness.transport.send(result(1, { tools: [] })));
  await flush();
  assert.equal(harness.stdout.writes.length, 1);

  const failure = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  harness.stdout.writes[0].fail(failure);

  // The failed write closes the transport synchronously and never settles a
  // successful slice; the guard is already waiting for the event Node would
  // emit on its next tick.
  assert.equal(harness.transport.isClosed, true, 'the failed write closes synchronously');
  assert.notEqual(write.state, 'resolved', 'a failed slice never settles a success');
  assert.deepEqual(harness.diagnostics, ['TRANSPORT_FAILURE'], 'one fixed diagnostic');
  assert.equal(harness.closedCount(), 1);
  assert.equal(harness.stdout.listenerCount('error'), 1, 'the guard waits for the event');

  await flush();
  assert.equal(write.state, 'rejected', 'the pending frame genuinely rejects');
  assert.ok(write.value instanceof Error);
  assert.equal(harness.stdout.listenerCount('error'), 0, 'the guard is removed when no event comes');
  assert.equal(harness.stdout.listenerCount('drain'), 0, 'the drain listener is gone');
  assert.equal(harness.stdin.listenerCount('readable'), 0);
  assert.equal(harness.pendingTimers(), 0);
  assert.deepEqual(harness.transport.snapshot(), {
    era: 'modern',
    queued: 0,
    active: null,
    outstandingBytes: 0,
    reservedBytes: 0,
    inputBytes: 0,
    initialized: false,
    paused: false,
    closed: true,
  });
  assert.equal(harness.stdout.writes.length, 1, 'no slice is issued after the failure');
});

// --- cancellation -----------------------------------------------------------

test('removes a queued cancellation target without serving it', async () => {
  const harness = createHarness();
  await harness.transport.start();
  harness.stdin.push(
    encode(
      request(1, 'tools/list', envelope()),
      request(2, 'tools/list', envelope()),
      request(3, 'tools/list', envelope()),
      request(4, 'tools/list', envelope()),
      cancellation(3),
      cancellation(42),
    ),
  );
  await flush();

  assert.equal(harness.transport.snapshot().active, 1);
  assert.equal(harness.transport.snapshot().queued, 2, 'the cancelled target left the FIFO');

  const served = [];
  for (let index = 0; index < 3; index += 1) {
    const id = harness.transport.snapshot().active;
    served.push(id);
    settleWrite(harness.transport.send(result(id, { tools: [] })));
    await flush();
  }

  assert.deepEqual(served, [1, 2, 4]);
  assert.deepEqual(
    harness.stdout.messages.map((message) => message.id),
    [1, 2, 4],
  );
  assert.equal(harness.transport.snapshot().queued, 0);
});

test('aborts the active request locally and suppresses its one completion', async () => {
  const harness = createHarness();
  await harness.transport.start();
  harness.stdin.push(
    encode(request(1, 'tools/list', envelope()), request(2, 'tools/list', envelope())),
  );
  await flush();

  const signal = harness.transport.requestSignal(1);
  assert.equal(signal instanceof AbortSignal, true);
  assert.equal(signal.aborted, false);
  assert.equal(harness.transport.requestSignal(2), undefined, 'only the dispatched id has a signal');
  assert.equal(harness.transport.requestSignal(1), harness.transport.activeSignal());

  harness.stdin.push(encode(cancellation(1), cancellation(1)));
  await flush();
  assert.equal(signal.aborted, true, 'the local dispatch signal is aborted once');
  assert.equal(harness.transport.snapshot().active, 1, 'the slot waits for the SDK completion');

  const completion = settleWrite(harness.transport.send(result(1, { tools: [] })));
  await flush();
  assert.equal(completion.state, 'resolved');
  assert.equal(harness.stdout.writes.length, 0, 'the unsent reply is suppressed');
  assert.equal(harness.transport.snapshot().active, 2, 'the successor takes the slot');
  assert.equal(harness.transport.snapshot().reservedBytes, 0);
});

test('ignores a cancellation for a completed request', async () => {
  const harness = createHarness();
  await harness.transport.start();
  harness.stdin.push(encode(request(1, 'tools/list', envelope())));
  await flush();
  settleWrite(harness.transport.send(result(1, { tools: [] })));
  await flush();
  assert.equal(harness.stdout.writes.length, 1);

  harness.stdin.push(encode(cancellation(1), request(2, 'tools/list', envelope())));
  await flush();
  assert.equal(harness.transport.snapshot().active, 2);
  assert.equal(harness.stdout.writes.length, 1, 'no history means no revival');
  settleWrite(harness.transport.send(result(2, { tools: [] })));
  await flush();
  assert.equal(harness.stdout.writes.length, 2);
});

// --- static listen ----------------------------------------------------------

test('serves a static listen without reaching the SDK and allows later calls', async () => {
  const harness = createHarness();
  await harness.transport.start();
  const listen = request('listen-1', 'subscriptions/listen', {
    ...envelope(),
    notifications: { toolsListChanged: true },
  });
  harness.stdin.push(encode(listen));
  await flush();

  assert.deepEqual(harness.delivered, [], 'no listen is ever delivered to the SDK');
  assert.deepEqual(harness.stdout.messages, [
    {
      jsonrpc: '2.0',
      method: 'notifications/subscriptions/acknowledged',
      params: { notifications: {}, _meta: { [SUBSCRIPTION_ID_KEY]: 'listen-1' } },
    },
    {
      jsonrpc: '2.0',
      id: 'listen-1',
      result: {
        resultType: 'complete',
        _meta: {
          [SUBSCRIPTION_ID_KEY]: 'listen-1',
          [SERVER_INFO_KEY]: { name: '@teekirol/mcp', version: '0.1.0' },
        },
      },
    },
  ]);
  assert.equal(harness.transport.snapshot().active, null);
  assert.equal(harness.transport.snapshot().reservedBytes, 0);

  harness.stdin.push(encode(request(7, 'tools/list', envelope())));
  await flush();
  assert.equal(harness.transport.snapshot().active, 7);
  settleWrite(harness.transport.send(result(7, { tools: [] })));
  await flush();
  assert.deepEqual(
    harness.stdout.messages.map((message) => message.id ?? message.method),
    ['notifications/subscriptions/acknowledged', 'listen-1', 7],
  );

  harness.stdin.push(encode(request(8, 'subscriptions/listen', { ...envelope(), notifications: {} })));
  await flush();
  const typed = harness.stdout.messages.slice(3);
  assert.equal(typed.length, 2);
  assert.equal(typed[0].params._meta[SUBSCRIPTION_ID_KEY], 8);
  assert.equal(typed[1].id, 8);
  assert.equal(typed[1].result._meta[SUBSCRIPTION_ID_KEY], 8);
  assert.equal(harness.closedCount(), 0, 'no change event or duplicate completion');
});

test('cancellation during a committed acknowledgment suppresses the completion', async () => {
  const harness = createHarness({ synchronous: false });
  await harness.transport.start();
  harness.stdin.push(
    encode(
      request(7, 'subscriptions/listen', { ...envelope(), notifications: { toolsListChanged: true } }),
    ),
  );
  await flush();
  assert.equal(harness.stdout.writes.length, 1, 'the acknowledgment is committed');

  harness.stdin.push(encode(cancellation(7)));
  await flush();
  assert.equal(harness.transport.snapshot().active, 7, 'the slot waits for the committed frame');

  harness.stdout.writes[0].complete();
  await flush();
  assert.equal(harness.stdout.writes.length, 1, 'the completion is suppressed');
  assert.deepEqual(harness.stdout.messages.map((message) => message.method ?? message.id), [
    'notifications/subscriptions/acknowledged',
  ]);
  assert.equal(harness.transport.snapshot().active, null);
  assert.equal(harness.transport.snapshot().reservedBytes, 0);

  harness.stdin.push(encode(request(8, 'tools/list', envelope())));
  await flush();
  assert.equal(harness.transport.snapshot().active, 8, 'the pipes keep serving');
});

// --- input bounds and diagnostics -------------------------------------------

test('closes on an undecoded read-buffer overflow with one fixed diagnostic', async () => {
  const harness = createHarness();
  await harness.transport.start();
  harness.stdin.push(Buffer.alloc(transportSource.MAX_INPUT_BYTES + 1, 0x61));
  await flush();

  assert.equal(harness.transport.isClosed, true);
  assert.deepEqual(harness.diagnostics, ['INVALID_FRAME']);
  assert.equal(harness.closedCount(), 1);
  assert.equal(harness.stdout.writes.length, 0);
  assert.equal(harness.transport.snapshot().inputBytes, 0);
  assert.equal(harness.stdout.writes.length, 0);
});

test('discards corrupt frames, keeps serving and rejects a trailing partial line', async () => {
  const harness = createHarness();
  await harness.transport.start();
  harness.stdin.push(Buffer.concat([Buffer.from('{not json}\n'), Buffer.from([0xff, 0xfe, 0x0a])]));
  await flush();

  assert.deepEqual(harness.diagnostics, ['INVALID_FRAME', 'INVALID_FRAME']);
  assert.equal(harness.transport.isClosed, false, 'undecodable input does not stop serving');

  harness.stdin.push(encode(request(1, 'tools/list', envelope())));
  await flush();
  assert.equal(harness.transport.snapshot().active, 1);
  settleWrite(harness.transport.send(result(1, { tools: [] })));
  await flush();
  assert.equal(harness.stdout.writes.length, 1);

  harness.stdin.push(Buffer.from('{"jsonrpc":"2.0"'));
  await flush();
  harness.stdin.push(null);
  await flush();
  assert.equal(harness.transport.isClosed, true);
  assert.deepEqual(harness.diagnostics, ['INVALID_FRAME', 'INVALID_FRAME', 'INVALID_FRAME']);
  assert.equal(harness.transport.snapshot().inputBytes, 0, 'no raw remainder is retained');
});

test('discards queued and retained complete requests at a clean EOF', async () => {
  const harness = createHarness();
  await harness.transport.start();

  const frames = Array.from({ length: 10 }, (_, index) =>
    request(index + 1, 'tools/list', envelope()),
  );
  harness.stdin.push(encode(...frames));
  await flush();

  assert.deepEqual(harness.delivered.map((message) => message.id), [1]);
  const capacity = harness.transport.snapshot();
  assert.equal(capacity.active, 1, 'one request is dispatched');
  assert.equal(capacity.queued, 8, 'eight requests fill the queue');
  assert.equal(capacity.inputBytes, lineLength(frames[9]), 'the tenth line is retained whole');
  assert.equal(capacity.paused, true);

  harness.stdin.push(null);
  await flush();
  assert.equal(
    harness.transport.isClosed,
    false,
    'a capacity pause leaves the end of the stream unread',
  );

  // The peer closed its write end; a paused stream surfaces that end only once
  // it is read, exactly as the pipe's own EOF does.
  harness.stdin.read(0);
  await flush();

  assert.equal(harness.transport.isClosed, true);
  assert.deepEqual(harness.diagnostics, [], 'complete retained requests are not a framing error');
  assert.equal(harness.stdout.writes.length, 0, 'discarded requests are never answered');
  assert.deepEqual(
    harness.delivered.map((message) => message.id),
    [1],
    'retained requests are not decoded on shutdown',
  );
  assert.deepEqual(harness.transport.snapshot(), {
    era: 'modern',
    queued: 0,
    active: null,
    outstandingBytes: 0,
    reservedBytes: 0,
    inputBytes: 0,
    initialized: false,
    paused: false,
    closed: true,
  });
  assert.equal(harness.closedCount(), 1);
  assert.equal(harness.pendingTimers(), 0);
});

// --- legacy era gates -------------------------------------------------------

test('serves a legacy ping coalesced with its initialize once the result is written', async () => {
  const harness = createHarness();
  await harness.transport.start();

  // One chunk carries the handshake and the liveness request the client sends
  // next, before it has seen the negotiated revision.
  harness.stdin.push(encode(legacyInitialize(1), request(2, 'ping')));
  await flush();

  assert.deepEqual(
    harness.delivered.map((message) => message.method),
    ['initialize'],
    'the ping waits for the handshake result',
  );
  assert.equal(harness.transport.snapshot().queued, 1);

  settleWrite(harness.transport.send(result(1, { protocolVersion: LEGACY_REVISION })));
  await flush();

  assert.deepEqual(
    harness.delivered.map((message) => message.method),
    ['initialize', 'ping'],
    'the admitted ping is dispatched as soon as the result is written',
  );
  assert.equal(harness.transport.snapshot().queued, 0);
  assert.equal(
    harness.transport.snapshot().initialized,
    false,
    'the liveness request needs no notifications/initialized',
  );

  settleWrite(harness.transport.send(result(2, {})));
  await flush();
  assert.deepEqual(harness.stdout.messages, [
    result(1, { protocolVersion: LEGACY_REVISION }),
    result(2, {}),
  ]);
  assert.equal(harness.transport.snapshot().active, null);
  await harness.transport.close();
});

test('refuses legacy application calls before initialized and an unopened ping', async () => {
  const harness = createHarness();
  await harness.transport.start();

  // A claim-less ping with no handshake at all would pin an SDK instance as the
  // legacy opening, so it is refused locally.
  harness.stdin.push(encode(request(1, 'ping')));
  await flush();
  assert.equal(harness.delivered.length, 0, 'nothing is dispatched without a handshake');
  assert.deepEqual(harness.stdout.messages, [
    { jsonrpc: '2.0', id: 1, error: { code: -32600, message: 'Invalid Request' } },
  ]);

  harness.stdin.push(encode(legacyInitialize(2)));
  await flush();
  settleWrite(harness.transport.send(result(2, { protocolVersion: LEGACY_REVISION })));
  await flush();
  assert.equal(harness.transport.snapshot().initialized, false);

  harness.stdin.push(
    encode(
      request(3, 'tools/list'),
      request(4, 'tools/call', { name: TOOL_NAMES[3], arguments: {} }),
    ),
  );
  await flush();

  assert.deepEqual(
    harness.delivered.map((message) => message.method),
    ['initialize'],
    'application calls wait for initialized',
  );
  assert.deepEqual(
    harness.stdout.messages
      .slice(2)
      .map((message) => [message.id, message.error.code, message.error.message]),
    [
      [3, -32600, 'Invalid Request'],
      [4, -32600, 'Invalid Request'],
    ],
  );

  harness.stdin.push(encode(notification('notifications/initialized')));
  await flush();
  assert.equal(harness.transport.snapshot().initialized, true);
  assert.deepEqual(
    harness.delivered.map((message) => message.method),
    ['initialize', 'notifications/initialized'],
  );

  harness.stdin.push(encode(request(5, 'ping'), notification('notifications/initialized')));
  await flush();
  assert.deepEqual(
    harness.delivered.map((message) => message.method),
    ['initialize', 'notifications/initialized', 'ping'],
    'one control frame is delivered and ping is served once ready',
  );
  settleWrite(harness.transport.send(result(5, {})));
  await flush();
  assert.equal(harness.transport.snapshot().active, null);
  await harness.transport.close();
});

test('passes a well-formed legacy initialize date through to the SDK', async () => {
  // The claim's date says nothing about the request shape: a future date and
  // the modern revision's own date both reach the SDK, which counter-offers.
  for (const claimed of ['2027-01-01', MODERN_REVISION]) {
    const harness = createHarness();
    await harness.transport.start();

    harness.stdin.push(encode(legacyInitialize(1, claimed)));
    await flush();

    assert.deepEqual(
      harness.delivered.map((message) => [message.method, message.params.protocolVersion]),
      [['initialize', claimed]],
      `the adapter adds no revision verdict for ${claimed}`,
    );
    assert.equal(harness.stdout.writes.length, 0, 'no local version error is written');
    assert.equal(harness.transport.snapshot().era, 'legacy');

    settleWrite(harness.transport.send(result(1, { protocolVersion: LEGACY_REVISION })));
    await flush();
    assert.equal(harness.transport.snapshot().era, 'legacy');
    await harness.transport.close();
  }

  // The date form is still client validation, not a revision cutoff.
  const harness = createHarness();
  await harness.transport.start();
  harness.stdin.push(encode(legacyInitialize(1, '2027-19-01')));
  await flush();
  assert.equal(harness.delivered.length, 0);
  assert.deepEqual(harness.stdout.messages, [
    { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Invalid params' } },
  ]);
  await harness.transport.close();
});

test('a refused initialize never marks the connection ready', async () => {
  const harness = createHarness();
  await harness.transport.start();
  harness.stdin.push(encode(legacyInitialize(1), notification('notifications/initialized')));
  await flush();
  assert.deepEqual(harness.delivered.map((message) => message.method), ['initialize']);

  settleWrite(
    harness.transport.send({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32602, message: 'Invalid params' },
    }),
  );
  await flush();
  assert.equal(harness.transport.snapshot().initialized, false);
  assert.deepEqual(harness.stdout.messages, [
    { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Invalid params' } },
  ]);

  harness.stdin.push(encode(request(2, 'tools/list')));
  await flush();
  assert.equal(harness.delivered.length, 1, 'a failed handshake serves no application call');
  assert.deepEqual(harness.stdout.messages.at(-1), {
    jsonrpc: '2.0',
    id: 2,
    error: { code: -32600, message: 'Invalid Request' },
  });
  assert.equal(harness.transport.snapshot().initialized, false);

  harness.stdin.push(
    encode(legacyInitialize(3), notification('notifications/initialized')),
  );
  await flush();
  assert.deepEqual(harness.delivered.map((message) => message.method), [
    'initialize',
    'initialize',
  ]);
  settleWrite(harness.transport.send(result(3, { protocolVersion: LEGACY_REVISION })));
  await flush();
  assert.deepEqual(harness.delivered.map((message) => message.method), [
    'initialize',
    'initialize',
    'notifications/initialized',
  ]);
  assert.equal(harness.transport.snapshot().initialized, true, 'a corrected retry opens the era');
});

test('a pinned connection refuses a cross-era handshake without version data', async () => {
  const harness = createHarness();
  await harness.transport.start();
  harness.stdin.push(encode(request(1, 'tools/list', envelope())));
  await flush();
  settleWrite(harness.transport.send(result(1, { tools: [] })));
  await flush();
  assert.equal(harness.transport.snapshot().era, 'modern');

  // A legacy-shaped handshake after the modern pin claims no revision
  // metadata, so the refusal carries no data at all.
  harness.stdin.push(encode(legacyInitialize(2)));
  await flush();
  assert.deepEqual(harness.stdout.messages.at(-1), {
    jsonrpc: '2.0',
    id: 2,
    error: { code: -32602, message: 'Invalid params' },
  });

  // A modern claim on the handshake names a revision this server serves, so
  // the refusal is a fixed invalid request and never an unsupported version.
  harness.stdin.push(
    encode(
      request(3, 'initialize', {
        ...envelope(),
        protocolVersion: MODERN_REVISION,
        capabilities: {},
        clientInfo: { name: 'transport-test', version: '1.0.0' },
      }),
    ),
  );
  await flush();
  assert.deepEqual(harness.stdout.messages.at(-1), {
    jsonrpc: '2.0',
    id: 3,
    error: { code: -32600, message: 'Invalid Request' },
  });
  assert.equal(harness.transport.snapshot().era, 'modern', 'the pinned era is unchanged');
  assert.equal(harness.transport.snapshot().initialized, false);
  await harness.transport.close();
});

// --- CLI seams --------------------------------------------------------------

async function reviewedRecords() {
  const read = async (name) =>
    JSON.parse(await readFile(join(packageRoot, 'data', name), 'utf8'));
  return {
    provenance: await read('provenance.json'),
    catalog: await read('catalog.json'),
    contract: await read('contracts/conversations-read-v1.json'),
    fixture: await read('fixtures/empty-conversation.json'),
  };
}

/** Minimal SDK-side channel: records what the server sends, delivers what a test gives it. */
function sdkChannel() {
  const sent = [];
  return {
    sent,
    async start() {},
    async send(message) {
      sent.push(message);
    },
    async close() {},
  };
}

async function respond(channel, id, request) {
  channel.onmessage?.(request);
  for (let tick = 0; tick < 8; tick += 1) {
    const found = channel.sent.find(
      (message) => message.id === id && ('result' in message || 'error' in message),
    );
    if (found !== undefined) return found;
    await flush();
  }
  throw new Error(`no response for request ${id}`);
}

test('a corrupt startup record exits nonzero with one fixed diagnostic', async () => {
  const records = await reviewedRecords();
  const stdin = new Readable({ read() {} });
  const stdout = new ControlledOutput({ synchronous: true });
  const stderr = new ControlledOutput({ synchronous: true });
  const exits = [];

  const handle = cliSource.runCli({
    stdin,
    stdout,
    stderr,
    signals: [],
    exit: (code) => exits.push(code),
    records: { ...records, provenance: {} },
  });

  assert.deepEqual(exits, [1]);
  assert.equal(stderr.frames.map((chunk) => chunk.toString('utf8')).join(''), 'STARTUP_FAILURE\n');
  assert.equal(stdout.writes.length, 0, 'nothing is written to the protocol pipe');
  assert.equal(stdin.listenerCount('readable'), 0);
  await handle.close();
});

test('a fixed diagnostic is written once and injected pipes never exit the process', async () => {
  const records = await reviewedRecords();
  const stdin = new Readable({ read() {} });
  const stdout = new ControlledOutput({ synchronous: true });
  const stderr = new ControlledOutput({ synchronous: true });
  const exits = [];

  const handle = cliSource.runCli({
    stdin,
    stdout,
    stderr,
    signals: [],
    exit: (code) => exits.push(code),
    records,
  });

  stdin.push(Buffer.from('{not json}\n{still not json}\n'));
  await settle();
  stdin.push(null);
  await settle();

  assert.equal(stderr.frames.map((chunk) => chunk.toString('utf8')).join(''), 'INVALID_FRAME\n');
  assert.equal(stdout.writes.length, 0);
  assert.deepEqual(exits, [], 'a source test owns its event loop, so no exit is requested');
  await handle.close();
  assert.deepEqual(exits, []);
});

test('handlers skip the catalog when the request signal is already aborted', async () => {
  const aborted = new AbortController();
  aborted.abort();
  let catalogCalls = 0;
  const descriptor = (name) => ({
    name,
    inputSchema: { type: 'object' },
    outputSchema: { type: 'object' },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  });
  const catalog = {
    descriptors: TOOL_NAMES.map(descriptor),
    hasTool: (name) => TOOL_NAMES.includes(name),
    call: () => {
      catalogCalls += 1;
      throw new Error('catalog work must not start for an aborted request');
    },
  };

  const channel = sdkChannel();
  const server = cliSource.createServer(catalog, {
    requestSignal: (id) => (id === 7 || id === 9 ? aborted.signal : undefined),
  });
  await server.connect(channel);

  const initialized = await respond(channel, 1, legacyInitialize(1));
  assert.equal(initialized.result.protocolVersion, LEGACY_REVISION);

  const cancelled = await respond(
    channel,
    7,
    request(7, 'tools/call', { name: TOOL_NAMES[3], arguments: { fixtureId: 'empty-conversation' } }),
  );
  assert.equal(catalogCalls, 0, 'the aborted call never reaches the catalog');
  assert.deepEqual(cancelled.result.content, [{ type: 'text', text: 'INTERNAL_ERROR' }]);
  assert.equal(cancelled.result.isError, true);

  const listed = await respond(channel, 9, request(9, 'tools/list'));
  assert.deepEqual(listed.result.tools, []);

  const served = await respond(channel, 8, request(8, 'tools/list'));
  assert.equal(served.result.tools.length, TOOL_NAMES.length);
  assert.deepEqual(
    served.result.tools.map((tool) => tool.name),
    TOOL_NAMES,
  );
  await server.close();
});

test('a cancellation admitted with its call suppresses the reply end to end', async () => {
  const records = await reviewedRecords();
  const stdin = new Readable({ read() {} });
  const stdout = new ControlledOutput({ synchronous: true });
  const stderr = new ControlledOutput({ synchronous: true });

  const handle = cliSource.runCli({
    stdin,
    stdout,
    stderr,
    signals: [],
    exit: () => {},
    records,
  });

  stdin.push(encode(legacyInitialize(1), notification('notifications/initialized')));
  await settle();
  assert.deepEqual(stdout.messages.map((message) => message.id), [1]);

  stdin.push(
    encode(
      request(2, 'tools/call', {
        name: TOOL_NAMES[3],
        arguments: { fixtureId: 'empty-conversation' },
      }),
      cancellation(2),
    ),
  );
  await settle();
  assert.deepEqual(
    stdout.messages.filter((message) => message.id === 2),
    [],
    'the cancelled call leaves no frame',
  );

  stdin.push(
    encode(
      request(3, 'tools/call', {
        name: TOOL_NAMES[3],
        arguments: { fixtureId: 'empty-conversation' },
      }),
    ),
  );
  await settle();
  const answer = stdout.messages.find((message) => message.id === 3);
  assert.equal(answer.result.structuredContent.body.access, 'empty');
  assert.deepEqual(JSON.parse(answer.result.content[0].text), answer.result.structuredContent);
  assert.equal(stderr.writes.length, 0);
  await handle.close();
});
