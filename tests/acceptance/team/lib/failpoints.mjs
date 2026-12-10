/**
 * The test-only failpoint protocol, and what each crash window must show.
 *
 * Crash windows live between "the effect exists" and "the local record says so". They cannot
 * be arranged from outside the process deterministically — killing the API a millisecond after
 * a ledger write is a race, and rewriting rows in SQL would fake the very outcome under test.
 * The fixture composition therefore offers four named pause points, in fixture mode only:
 *
 *   CONCIERGE_TEAM_FAILPOINT=<name>
 *   CONCIERGE_TEAM_FAILPOINT_DIR=<absolute local directory>
 *
 * On reaching the configured point the API writes `<dir>/<name>.reached` (one JSON line:
 * `{"point": "<name>", "at": "<iso>"}`) and blocks the request. The rehearsal waits for that
 * marker, `SIGKILL`s the API, and restarts without the failpoint: a genuine crash in the middle
 * of the window, with the ledger and the database left exactly as the crash found them.
 *
 * The marker is always written by the API under test into a directory this run created. A
 * missing marker is a failed check naming the point and the invariant it must observe; it is
 * never satisfied by a fabricated outcome or by a different pause.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { sleep } from './harness.mjs';

export const FAILPOINTS = {
  after_intent_before_send: {
    point: 'after_intent_before_send',
    window: 'the send intent is persisted, the merchant transport has not been called',
    required: [
      'no ledger receipt at the pause; the restart reconciles by the original key and writes at most one',
      'no answer is invented, and a second key is never created',
    ],
  },
  after_send_before_ack: {
    point: 'after_send_before_ack',
    window: 'the ledger receipt exists, the delivery acknowledgement has not been persisted',
    required: [
      'exactly one receipt after the restart',
      'the restart reconciles the send as accepted from the receipt, not from a timeout',
    ],
  },
  after_intake_before_join: {
    point: 'after_intake_before_join',
    window: 'the authenticated reply is recorded, the task and publication are not',
    required: [
      'one inbox event and one evidence row survive the restart',
      'exactly one publication follows, and the customer sees one attributed answer',
    ],
  },
  after_publication_before_ack: {
    point: 'after_publication_before_ack',
    window: 'the publication row exists, the provider has not been told it was handled',
    required: [
      'a replayed provider event is a duplicate',
      'one publication and one attributed answer, never a second',
    ],
  },
};

export function failpointEnv(directory, point) {
  return {
    CONCIERGE_TEAM_FAILPOINT: point,
    CONCIERGE_TEAM_FAILPOINT_DIR: directory,
  };
}

export function markerFile(directory, point) {
  return join(directory, `${point}.reached`);
}

export function markerSeen(directory, point) {
  const file = markerFile(directory, point);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { point, at: null, unparsable: true };
  }
}

/**
 * Waits for a pause marker. Returns the marker, or null when the API ran the action to
 * completion without pausing — the signal that the configured window was not reached.
 */
export async function awaitMarker(directory, point, { timeoutMs = 15_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const marker = markerSeen(directory, point);
    if (marker !== null) return marker;
    await sleep(100);
  }
  return null;
}
