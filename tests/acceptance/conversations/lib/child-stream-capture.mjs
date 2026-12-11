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
 *  * the exact **byte count** each stream delivered, a bounded fact a diagnostic may report.
 *
 * Decoding is streaming (`StringDecoder`), so a multi-byte UTF-8 sequence split across two `Buffer`
 * chunks decodes to the character it is rather than to two replacement characters. Scanning keeps one
 * **overlap** of one character less than the longest value of either kind, which is exactly what a value
 * split across a chunk boundary needs and no more than that; the overlap is dropped from every scan
 * after it has been used. Sentinel detection is `includes` on a window of `overlap + chunk`, never on a
 * concatenation of the two streams: the streams are independent observations and stay that way.
 *
 * Nothing here starts, stops or writes to a process, and nothing here decides what a match means: a
 * caller reads `tail`, `bytes`, `matched` and `needleFound`, and reports a count or a static stage —
 * never the text it was given.
 */
import { StringDecoder } from 'node:string_decoder';

/** How much decoded text one stream retains for its own fixed output assertion. */
export const DEFAULT_TAIL_CHARS = 8 * 1024;

/** The two streams every child of these lanes is captured on, and the only names this module knows. */
const STREAM_NAMES = ['stdout', 'stderr'];

function newStream() {
  return {
    decoder: new StringDecoder('utf8'),
    /** The overlap kept for a value that continues in the next chunk: bounded, then dropped. */
    pending: '',
    /** The retained end of this stream, and the only text this module keeps. */
    tail: '',
    /** How many bytes this stream delivered, whatever became of their decoded text. */
    bytes: 0,
    /** Whether this stream's readable side has ended, so a drain is a fact rather than a wait. */
    ended: false,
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

  const streams = new Map(STREAM_NAMES.map((name) => [name, newStream()]));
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

  return {
    /** One raw chunk of one stream: decoded streaming, scanned at once, retained only as its tail. */
    push(name, chunk) {
      const state = stream(name);
      state.bytes += chunk.length;
      absorb(state, state.decoder.write(chunk));
    },
    /** This stream's readable side ended: flush the decoder and scan what it held back, once. */
    end(name) {
      const state = stream(name);
      if (state.ended) return;
      state.ended = true;
      absorb(state, state.decoder.end());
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
      return stream(name).ended;
    },
  };
}

/**
 * Capture one real child's two streams from the moment they start until both have closed.
 *
 * The returned `drained` settles only once each attached stream has ended, closed or errored — so
 * nothing that arrived is still unread when a caller looks at the tail, the bytes or a match. A stream
 * the child does not have (stdio `ignore`) counts as already drained and is never a stream this capture
 * invents.
 */
export function attachChildCapture(child, options = {}) {
  const capture = createChildCapture(options);
  const drains = [];
  for (const name of STREAM_NAMES) {
    const readable = child?.[name];
    if (readable === null || readable === undefined) continue;
    readable.on('data', (chunk) => capture.push(name, chunk));
    drains.push(
      new Promise((settle) => {
        // `end` is the readable side finishing; `close` also fires for a destroyed stream, and an
        // `error` ends it as surely as either. Whichever comes first ends this stream's capture exactly
        // once, and a stream is never counted twice.
        const finish = () => {
          capture.end(name);
          settle();
        };
        readable.once('end', finish);
        readable.once('close', finish);
        readable.once('error', finish);
      }),
    );
  }
  return { capture, drained: Promise.all(drains).then(() => undefined) };
}
