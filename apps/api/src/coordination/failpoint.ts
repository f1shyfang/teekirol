import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The test-only crash-window protocol for the fixture merchant send.
 *
 * The rehearsal cannot arrange "the effect exists but its acknowledgement does not" from
 * the outside: killing the API a millisecond after a ledger write is a race. So the fixture
 * composition offers four named pause points, each exactly at a boundary the design cares
 * about:
 *
 * | point | what is durable when the process pauses |
 * | --- | --- |
 * | `after_intent_before_send` | the send intent and its stable key; the transport has not been called |
 * | `after_send_before_ack` | the ledger row; the delivery acknowledgement has not been written |
 * | `after_intake_before_join` | the inbox event and the evidence; the task and publication are not |
 * | `after_publication_before_ack` | the publication; the provider has not been answered |
 *
 * On reaching the configured point the API writes `<dir>/<point>.reached` (one JSON line)
 * and then blocks the request until the process is killed. A point that is not configured
 * does nothing at all, so ordinary operation pays no cost and there is no way to switch a
 * live deployment into a paused state by accident: the pause exists only in `fixture` mode,
 * with an explicit point name and a local directory.
 */

export const COORDINATION_FAILPOINTS = [
  'after_intent_before_send',
  'after_send_before_ack',
  'after_intake_before_join',
  'after_publication_before_ack',
] as const;

export type CoordinationFailpoint = (typeof COORDINATION_FAILPOINTS)[number];

export function isCoordinationFailpoint(value: string): value is CoordinationFailpoint {
  return (COORDINATION_FAILPOINTS as readonly string[]).includes(value);
}

export interface CoordinationFailpointConfig {
  readonly point: CoordinationFailpoint;
  /** Local directory the marker file is written into. Never a URL or a remote share. */
  readonly directory: string;
}

export interface FailpointGate {
  /** The configured point, or null when no pause is armed. */
  readonly point: CoordinationFailpoint | null;
  /**
   * Pause here when this is the configured point: write the marker once, then block.
   *
   * Returns immediately for every other point, so it can be awaited unconditionally.
   */
  reached(point: CoordinationFailpoint): Promise<void>;
}

/** Longest a paused request waits before it continues; the rehearsal kills the process. */
const DEFAULT_PAUSE_MS = 15 * 60 * 1000;

export function createFailpointGate(options: {
  readonly config: CoordinationFailpointConfig | null;
  readonly now: () => string;
  readonly log?: (line: string) => void;
  readonly pauseMs?: number;
}): FailpointGate {
  const config = options.config;
  const pauseMs = options.pauseMs ?? DEFAULT_PAUSE_MS;
  const written = new Set<CoordinationFailpoint>();

  return {
    point: config?.point ?? null,

    async reached(point: CoordinationFailpoint): Promise<void> {
      if (config === null || config.point !== point) return;

      if (!written.has(point)) {
        const file = join(config.directory, `${point}.reached`);
        mkdirSync(config.directory, { recursive: true });
        writeFileSync(file, `${JSON.stringify({ point, at: options.now() })}\n`, 'utf8');
        written.add(point);
        options.log?.(`coordination failpoint: paused at ${point} (marker ${file})`);
      }

      // Nothing else happens until the process dies. The timer is unref'd so a deliberate
      // shutdown is not blocked by a paused request.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pauseMs);
        timer.unref();
      });
    },
  };
}
