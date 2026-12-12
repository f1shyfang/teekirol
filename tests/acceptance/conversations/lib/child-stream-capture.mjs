/**
 * Bounded, streaming capture of one child process's two output streams.
 *
 * The mounted lanes of this directory run a child — the packaged quickstart, the compiled provisioner,
 * the compiled listener, the deterministic assistant — and then make two different kinds of claim about
 * what it printed: a fixed legitimate line it must carry, and the absence of a value it may never carry.
 * A retained suffix of each stream cannot substantiate the second claim for an output longer than the
 * suffix, so the scan happens on every chunk as it arrives and no whole history is kept at all.
 *
 * What one capture holds, per stream and never across the two:
 *
 *  * a **bounded tail** of the decoded text, for the fixed output assertions that read the end of a
 *    stream (`status commit-unknown`, `kid=…`, the readiness line) — the only retained text here;
 *  * a **boolean per sentinel**, set the first time that sentinel is seen anywhere in that stream, so a
 *    value that appeared before the retained tail still counts and one stream can never satisfy the
 *    check for the other;
 *  * a **boolean per needle**, the same way for this fixture's own fixed output lines, so a split line
 *    is still found without keeping the text it was found in;
 *  * the exact **byte count** each stream delivered, a bounded fact a diagnostic may report;
 *  * **how that stream finished**, because a match only says something about a capture that ended
 *    cleanly: `clean` is the readable `end` a pipe raises after its last byte, `incomplete` is an
 *    `error` or a `close` before that end, `absent` is a pipe the child was never given, and `open` is
 *    a stream still arriving.
 *
 * Decoding is streaming (`StringDecoder`), so a multi-byte UTF-8 sequence split across two `Buffer`
 * chunks decodes to the character it is rather than to two replacement characters. Scanning keeps one
 * **overlap** of one character less than the longest value of either kind, which is exactly what a value
 * split across a chunk boundary needs and no more than that; the overlap is dropped from every scan
 * after it has been used. Sentinel detection is `includes` on a window of `overlap + chunk`, never on a
 * concatenation of the two streams: the streams are independent observations and stay that way.
 *
 * A match is evidence only of a **complete** capture, so a stream that errored or closed before its
 * readable end records that fact instead of a clean end: what did arrive is still scanned, nothing of the
 * error is kept, echoed or printed, and `complete` then answers `false` for the rest of the run. A pipe
 * the child was never given (`stdio` `ignore`) is `absent` and **neutral** — it is never invented as a
 * stream and never makes a capture incomplete. `stopCapturedChild` carries the same rule to the process
 * itself: a child whose own `close` did not arrive inside its bound is not a confirmed shutdown, so a
 * caller that could not confirm one reports its fixed incomplete stage rather than a clean run.
 *
 * Nothing here decides what a match means, and nothing here invents a process fact: a caller reads
 * `tail`, `bytes`, `matched`, `needleFound` and `complete`, and reports a count or a static stage —
 * never the text it was given.
 */
import { StringDecoder } from 'node:string_decoder';

/** How much decoded text one stream retains for its own fixed output assertion. */
export const DEFAULT_TAIL_CHARS = 8 * 1024;

/** The two streams every child of these lanes is captured on, and the only names this module knows. */
export const CAPTURE_STREAMS = ['stdout', 'stderr'];

/** The four ways one stream's readable side can stand, and the two of them a complete one accepts. */
const CLEAN = 'clean';
const INCOMPLETE = 'incomplete';
const ABSENT = 'absent';
const OPEN = 'open';

function newStream() {
  return {
    decoder: new StringDecoder('utf8'),
    /** The overlap kept for a value that continues in the next chunk: bounded, then dropped. */
    pending: '',
    /** The retained end of this stream, and the only text this module keeps. */
    tail: '',
    /** How many bytes this stream delivered, whatever became of their decoded text. */
    bytes: 0,
    /** How this stream's readable side stands: `open`, `clean`, `incomplete` or `absent`. */
    outcome: OPEN,
    /** Whether the decoder has already been flushed, so the held-back text is scanned exactly once. */
    flushed: false,
    /** The static labels of every sentinel matched anywhere in this stream, in first-match order. */
    matches: [],
    /** The fixed output lines seen anywhere in this stream. */
    needles: new Set(),
  };
}

/** One sentinel: a static label a report may name, and the value that must never appear. */
function sentinelPair(entry) {
  const [label, value] = Array.isArray(entry) ? entry : [entry.label, entry.value];
  if (typeof label !== 'string' || label === '' || typeof value !== 'string' || value === '') {
    throw new TypeError('a sentinel needs a static label and a non-empty value');
  }
  return [label, value];
}

/**
 * One capture over one child's two streams.
 *
 * `sentinels` are `[label, value]` pairs whose presence is recorded as a boolean per stream, `needles`
 * are fixed strings a legitimate assertion looks for, and `tailChars` bounds the retained text of each
 * stream. The longest of either kind sets the overlap, so a value or a line split at a chunk boundary is
 * still whole when it is scanned.
 */
export function createChildCapture({ sentinels = [], needles = [], tailChars = DEFAULT_TAIL_CHARS } = {}) {
  if (!Number.isInteger(tailChars) || tailChars < 1) {
    throw new TypeError('tailChars must be a positive integer');
  }
  const pairs = sentinels.map(sentinelPair);
  const fixed = needles.map((needle) => String(needle)).filter((needle) => needle !== '');
  const longest = [...pairs.map(([, value]) => value), ...fixed]
    .reduce((length, value) => Math.max(length, value.length), 0);
  const overlap = longest > 1 ? longest - 1 : 0;

  const streams = new Map(CAPTURE_STREAMS.map((name) => [name, newStream()]));
  const stream = (name) => {
    const found = streams.get(name);
    if (found === undefined) throw new RangeError(`unknown stream: ${String(name)}`);
    return found;
  };

  /** Scan one decoded piece against this stream's own window, then keep only the bounded remains. */
  const absorb = (state, text) => {
    if (text === '') return;
    const window = state.pending + text;
    for (const [label, value] of pairs) {
      if (!state.matches.includes(label) && window.includes(value)) state.matches.push(label);
    }
    for (const needle of fixed) {
      if (!state.needles.has(needle) && window.includes(needle)) state.needles.add(needle);
    }
    state.tail = (state.tail + text).slice(-tailChars);
    state.pending = overlap === 0 ? '' : window.slice(-overlap);
  };

  /** Scan what the decoder held back, exactly once, whichever event ends this stream. */
  const flush = (state) => {
    if (state.flushed) return;
    state.flushed = true;
    absorb(state, state.decoder.end());
  };

  /**
   * End one stream with the outcome its own last event earns.
   *
   * A clean end is not final: an `error` can still arrive before the child closes, and that error
   * invalidates the clean end it followed, so `incomplete` is the outcome that may overwrite another. An
   * incomplete one is final in the other direction, because nothing observed later makes a stream whole.
   * Whatever ended it, the decoder is flushed and what it held back is scanned, so the text that did
   * arrive is never dropped — only the claim that the stream ended cleanly is.
   */
  const terminate = (state, outcome) => {
    if (state.outcome === INCOMPLETE) return;
    state.outcome = outcome;
    flush(state);
  };

  return {
    /** One raw chunk of one stream: decoded streaming, scanned at once, retained only as its tail. */
    push(name, chunk) {
      const state = stream(name);
      state.bytes += chunk.length;
      absorb(state, state.decoder.write(chunk));
    },
    /** This stream's readable side ended: flush the decoder and scan what it held back, once. */
    end(name) {
      terminate(stream(name), CLEAN);
    },
    /**
     * This stream errored, or closed before its readable side ended: scan what arrived, and record that
     * no complete observation of it will ever be made. The error itself is not kept. A clean end this
     * stream had already reached is invalidated here, because the error came before the child's close.
     */
    endedIncomplete(name) {
      terminate(stream(name), INCOMPLETE);
    },
    /** A pipe the child does not have: never a stream invented here, and never an incomplete one. */
    absent(name) {
      const state = stream(name);
      if (state.outcome === OPEN) state.outcome = ABSENT;
    },
    /** The bounded end of one stream, for the fixed lines a legitimate assertion reads. */
    tail(name) {
      return stream(name).tail;
    },
    /** How many bytes one stream delivered: a bounded fact, never the bytes themselves. */
    bytes(name) {
      return stream(name).bytes;
    },
    /** Whether any sentinel appeared anywhere in this one stream. */
    matched(name) {
      return stream(name).matches.length > 0;
    },
    /** The static labels matched in this one stream, so a report can count them without their values. */
    matchedLabels(name) {
      return [...stream(name).matches];
    },
    /** Whether one fixed line appeared anywhere in this one stream. */
    needleFound(name, needle) {
      return stream(name).needles.has(String(needle));
    },
    /** Whether this one stream has ended, so a caller can prove a drain rather than assume one. */
    ended(name) {
      return stream(name).outcome !== OPEN;
    },
    /**
     * Whether this one stream is a complete observation: its readable side ended cleanly, or the child
     * was never given that pipe, which is neutral rather than incomplete.
     */
    complete(name) {
      const { outcome } = stream(name);
      return outcome === CLEAN || outcome === ABSENT;
    },
  };
}

/**
 * Capture one real child's two streams from the moment they start until both have closed.
 *
 * The returned `drained` settles only once each attached stream has ended, closed or errored — so
 * nothing that arrived is still unread when a caller looks at the tail, the bytes or a match. Only the
 * readable `end` counts as a clean one: an `error`, or a `close` that arrives before that end, is
 * recorded as incomplete, and an error that arrives after a clean end but before the child closes
 * invalidates that end, so a caller that needs a complete capture asks `complete` instead of assuming a
 * settled drain was a clean one. A stream the child does not have (stdio `ignore`) is recorded absent
 * and is never a stream this capture invents.
 */
export function attachChildCapture(child, options = {}) {
  const capture = createChildCapture(options);
  const drains = [];
  for (const name of CAPTURE_STREAMS) {
    const readable = child?.[name];
    if (readable === null || readable === undefined) {
      capture.absent(name);
      continue;
    }
    readable.on('data', (chunk) => capture.push(name, chunk));
    drains.push(
      new Promise((settle) => {
        // `end` is the readable side finishing; `close` also fires for a destroyed stream, and an
        // `error` ends it as surely as either. The first of them settles this stream's drain exactly
        // once, while what each one *means* is decided on its own: `end` alone is a clean EOF, a `close`
        // counts only when the readable side never ended (it follows `end` on every ordinary stream), and
        // an `error` invalidates the capture even when it arrives after a clean `end` but before the
        // child closes — which is why that one is not guarded by the drain having settled.
        let settled = false;
        const settleOnce = () => {
          if (settled) return;
          settled = true;
          settle();
        };
        readable.once('end', () => {
          capture.end(name);
          settleOnce();
        });
        readable.once('close', () => {
          if (!capture.ended(name)) capture.endedIncomplete(name);
          settleOnce();
        });
        readable.once('error', () => {
          capture.endedIncomplete(name);
          settleOnce();
        });
      }),
    );
  }
  return { capture, drained: Promise.all(drains).then(() => undefined) };
}

/** One bounded delay: a live timer would otherwise hold the event loop open past the wait. */
export function boundedDelay(milliseconds) {
  let timer;
  const promise = new Promise((settle) => {
    timer = setTimeout(() => settle(null), milliseconds);
  });
  return { promise, clear: () => clearTimeout(timer) };
}

/**
 * Whether one child state is a complete observation of its own output.
 *
 * Both halves of the same question are asked of facts rather than assumed: the child's own `close`
 * arrived (`code` is set — `null` for a signal, which is still a close), and every pipe it was given
 * reached a clean readable end. The state is the one a caller already holds for the child, so nothing
 * about the process is restated here.
 */
export function captureIsComplete(state) {
  if (state === null || state === undefined) return false;
  return state.code !== undefined && CAPTURE_STREAMS.every((name) => state.capture.complete(name));
}

/**
 * One bounded shutdown of one captured child, and whether its close and drain were actually confirmed.
 *
 * The child is asked to stop with `SIGTERM`; only when its own `close` has not arrived inside the grace
 * bound is it killed, and only then is a second bound waited. A child that had already closed is waited
 * for inside one bound instead, and is never signalled. Every wait is against the one `state.exited`
 * result — which settles only after the child's own `close` and after both pipes have settled — and every
 * result is read rather than re-derived: a timer that wins is nothing confirmed, so a late change to the
 * state's own `code` or capture can never turn a timeout into a close or a complete capture. Both bounds
 * are ordinary timers a caller may substitute, so this decision is provable without a live process.
 * `closed` is the child's own close and `complete` adds the clean end of every pipe, so a shutdown that
 * timed out, and a stream that errored or closed early, are incomplete — the caller reports its fixed
 * stage instead of a completion it cannot substantiate. Cleanup stays bounded either way.
 */
export async function stopCapturedChild(state, { graceMs = 10_000, killMs = 10_000, delay = boundedDelay } = {}) {
  if (state === null || state === undefined || state.child === null || state.child === undefined) {
    // Nothing that could be signalled or confirmed: reported as such rather than waited on.
    return { closed: false, complete: false };
  }
  let confirmed;
  if (state.code === undefined) {
    state.child.kill('SIGTERM');
    const grace = delay(graceMs);
    confirmed = await Promise.race([state.exited, grace.promise]);
    grace.clear();
    if (confirmed === null) {
      // Only a grace bound that expired earns the second signal, and its result is read the same way: the
      // exit fact is the child's own `close`, so this wait is the drain's confirmation too, never a third
      // one of its own.
      state.child.kill('SIGKILL');
      const final = delay(killMs);
      confirmed = await Promise.race([state.exited, final.promise]);
      final.clear();
    }
  } else {
    // Already closed: the same settled result is awaited inside one bound, and nothing is signalled.
    const bound = delay(graceMs);
    confirmed = await Promise.race([state.exited, bound.promise]);
    bound.clear();
  }
  // A close is reported from the facts observed: the state's own close record, or a settled result that
  // arrived before its bound. A capture is complete only for that settled result plus clean EOFs, so a
  // shutdown whose drain was never confirmed is never a complete one — whatever a field says by now.
  const settledInBound = confirmed !== null && confirmed !== undefined;
  return {
    closed: state.code !== undefined || settledInBound,
    complete: settledInBound && captureIsComplete(state),
  };
}
