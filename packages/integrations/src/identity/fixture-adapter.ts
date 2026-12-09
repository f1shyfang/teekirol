import type { ChannelAddress } from '@teekirol/shared-types';

import { maskChannelAddress } from './masking.js';
import type {
  CancelChallengeCommand,
  CheckChallengeCommand,
  CheckChallengeResult,
  StartChallengeCommand,
  StartChallengeResult,
  VerificationConnectorContext,
  VerificationProvider,
} from './types.js';

/**
 * Fixture-only verification adapter.
 *
 * The adapter is scenario data, not a sandbox and not a provider stub that switches
 * itself on. It is constructed explicitly by a test or a fixture run and announces
 * `adapter: 'fixture'`, so a composition root can refuse to wire it outside those
 * contexts. It never reads process environment to decide whether a challenge is
 * genuine, and it has no "always match" switch.
 *
 * A challenge is answered only by its recorded expected response. A scenario may force
 * `mismatch`, `unavailable` or `timeout` to exercise the blocked paths; forcing an
 * outcome never authorises a verification.
 */
export const FIXTURE_CONNECTOR_ID = 'verification-fixture';

export interface FixtureChallenge {
  readonly verificationId: string;
  readonly companyId: string;
  readonly caseId: string;
  readonly subjectActorId: string;
  /** Fixture answer. Held in memory only; never recorded, returned or logged. */
  readonly expectedResponse: string;
  /** The registered contact the challenge would be delivered to. */
  readonly deliveryAddress: ChannelAddress;
  readonly forcedOutcome?: 'mismatch' | 'unavailable' | 'timeout';
}

export interface FixtureAdapterOptions {
  readonly challenges: readonly FixtureChallenge[];
  /** Deterministic clock for fixture runs; defaults to the wall clock. */
  readonly now?: () => string;
}

function sameAddress(left: ChannelAddress, right: ChannelAddress): boolean {
  return left.channel === right.channel && left.address === right.address;
}

/** Length-independent comparison, so a mismatch does not leak the answer's length. */
function constantTimeEquals(left: string, right: string): boolean {
  const length = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;
  for (let index = 0; index < length; index += 1) {
    difference |= (left.charCodeAt(index) | 0) ^ (right.charCodeAt(index) | 0);
  }
  return difference === 0;
}

function handleFor(challenge: FixtureChallenge): string {
  return `fixture-handle:${challenge.verificationId}`;
}

export function createFixtureVerificationAdapter(options: FixtureAdapterOptions): VerificationProvider {
  const now = options.now ?? (() => new Date().toISOString());
  const byVerification = new Map(options.challenges.map((challenge) => [challenge.verificationId, challenge]));

  function find(command: { companyId: string; verificationId: string }): FixtureChallenge | undefined {
    const challenge = byVerification.get(command.verificationId);
    if (!challenge || challenge.companyId !== command.companyId) return undefined;
    return challenge;
  }

  return {
    connectorId: FIXTURE_CONNECTOR_ID,
    adapter: 'fixture',

    async startChallenge(
      command: StartChallengeCommand,
      context: VerificationConnectorContext,
    ): Promise<StartChallengeResult> {
      const observedAt = now();
      if (context.verificationId !== command.verificationId || context.companyId !== command.companyId) {
        return {
          status: 'rejected',
          observedAt,
          error: {
            code: 'invalid_request',
            detail: 'the connector context and the start command describe different verifications',
            retryable: false,
          },
        };
      }

      const challenge = find(command);
      if (!challenge) {
        return {
          status: 'rejected',
          observedAt,
          error: {
            code: 'invalid_request',
            detail: 'no fixture challenge is registered for this verification',
            retryable: false,
          },
        };
      }
      if (!sameAddress(challenge.deliveryAddress, command.deliveryAddress)) {
        return {
          status: 'rejected',
          observedAt,
          error: {
            code: 'delivery_failed',
            detail: 'a fixture challenge is only delivered to its recorded contact',
            retryable: false,
          },
        };
      }
      if (challenge.forcedOutcome === 'unavailable') {
        return {
          status: 'unavailable',
          observedAt,
          error: {
            code: 'provider_unavailable',
            detail: 'fixture scenario forces provider unavailability',
            retryable: true,
          },
        };
      }

      return {
        status: 'started',
        challengeHandle: handleFor(challenge),
        deliveryHint: maskChannelAddress(challenge.deliveryAddress),
        observedAt,
      };
    },

    async checkChallenge(
      command: CheckChallengeCommand,
      context: VerificationConnectorContext,
    ): Promise<CheckChallengeResult> {
      const observedAt = now();
      const challenge = find(command);
      if (!challenge || command.challengeHandle !== handleFor(challenge)) {
        return {
          status: 'unavailable',
          observedAt,
          error: {
            code: 'challenge_unknown',
            detail: 'no fixture challenge matches this handle',
            retryable: false,
          },
        };
      }
      if (context.verificationId !== command.verificationId) {
        return {
          status: 'unavailable',
          observedAt,
          error: {
            code: 'invalid_request',
            detail: 'the connector context and the check command describe different verifications',
            retryable: false,
          },
        };
      }

      if (challenge.forcedOutcome === 'unavailable') {
        return {
          status: 'unavailable',
          observedAt,
          error: {
            code: 'provider_unavailable',
            detail: 'fixture scenario forces provider unavailability',
            retryable: true,
          },
        };
      }
      if (challenge.forcedOutcome === 'timeout') {
        return { status: 'unknown', reason: 'timeout', observedAt };
      }
      if (challenge.forcedOutcome === 'mismatch') {
        return { status: 'mismatched', observedAt };
      }

      return constantTimeEquals(command.response, challenge.expectedResponse)
        ? { status: 'matched', observedAt }
        : { status: 'mismatched', observedAt };
    },

    async cancelChallenge(command: CancelChallengeCommand): Promise<void> {
      const challenge = find(command);
      if (!challenge || command.challengeHandle !== handleFor(challenge)) {
        throw new Error('no fixture challenge matches this handle');
      }
    },
  };
}
