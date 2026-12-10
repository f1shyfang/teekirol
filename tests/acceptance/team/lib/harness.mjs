/**
 * Child-process control for the rehearsal.
 *
 * The rehearsal runs the real services as separate OS processes on loopback. Restarts are
 * real restarts: `SIGKILL` for a crash window, `SIGTERM` for a clean stop. Nothing is
 * restarted in-process, so a durable store is exercised rather than an object that happens to
 * still be in memory.
 */

import { spawn } from 'node:child_process';

const children = new Set();

export function start(label, command, args, { cwd, env }) {
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = [];
  const keep = (chunk) => {
    log.push(chunk.toString());
    // A runaway service must not grow the rehearsal's memory without bound.
    if (log.length > 400) log.splice(0, log.length - 400);
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  const handle = {
    label,
    child,
    log,
    exited: new Promise((done) => child.on('exit', (code, signal) => done({ code, signal }))),
  };
  child.on('exit', () => children.delete(handle));
  children.add(handle);
  return handle;
}

/** How long a signal gets before the next one is sent, and before the wait is abandoned. */
const STOP_GRACE_MS = 5_000;
const STOP_KILL_MS = 5_000;

/** Resolves `true` when `promise` settles within `ms`, `false` when it does not. */
async function settledWithin(promise, ms) {
  let timer;
  const boundary = new Promise((done) => {
    timer = setTimeout(() => done(false), ms);
  });
  try {
    return (await Promise.race([promise.then(() => true), boundary])) === true;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Stops one child, escalating from the requested signal to `SIGKILL`.
 *
 * A request paused inside a fixture failpoint holds the event loop in a way that never
 * reaches the shutdown hook, and a process wedged in a half-written response ignores
 * `SIGTERM`. Waiting on `exit` alone would hang the rehearsal in its own cleanup, so each
 * signal gets a bounded grace period and the last one is bounded too. Returns whether the
 * child actually exited, so a shutdown that had to escalate is still visible at the call site.
 */
export async function stop(handle, signal = 'SIGTERM') {
  if (handle === null || handle === undefined) return true;
  if (handle.child.exitCode !== null || handle.child.signalCode !== null) return true;
  handle.child.kill(signal);
  if (await settledWithin(handle.exited, STOP_GRACE_MS)) return true;
  handle.child.kill('SIGKILL');
  return settledWithin(handle.exited, STOP_KILL_MS);
}

export function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

export async function waitFor(label, url, { timeoutMs = 30_000, accept = (response) => response.ok } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no attempt';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { redirect: 'manual' });
      if (accept(response)) return response;
      lastError = `status ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(150);
  }
  throw new Error(`${label} did not answer at ${url}: ${lastError}`);
}

export async function portFree(url) {
  try {
    await fetch(url, { signal: AbortSignal.timeout(1_000) });
    return false;
  } catch {
    return true;
  }
}

export function logOf(handle) {
  return handle === null ? '' : handle.log.join('');
}

/**
 * Polls until `read` returns something truthy, then returns it; returns null on timeout.
 *
 * The dispatch, intake and publication work runs in the API's own request or sweep, not in
 * the rehearsal, so a fixed sleep would either be flaky or hide a crash window. This waits
 * for the durable/UI state the next step depends on and reports a timeout as a failure at
 * the call site.
 */
export async function pollUntil(read, { timeoutMs = 20_000, intervalMs = 200 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() >= deadline) return null;
    await sleep(intervalMs);
  }
}

export async function stopAll() {
  for (const handle of [...children]) await stop(handle, 'SIGTERM');
}
