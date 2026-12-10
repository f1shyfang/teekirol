import { randomUUID } from 'node:crypto';

import { maskChannelAddress } from '@teekirol/integrations';
import type {
  CancelChallengeCommand,
  CheckChallengeCommand,
  CheckChallengeResult,
  StartChallengeCommand,
  StartChallengeResult,
  VerificationConnectorContext,
  VerificationProvider,
} from '@teekirol/integrations';
import { channelAddressSchema, type ChannelAddress } from '@teekirol/shared-types';

import { DurableJsonFile } from './durable-json.js';

/**
 * The verification answer simulator for the pilot.
 *
 * No verification provider has been selected and no credential exists for one. This
 * adapter stands in for that provider and says so: `adapter: 'fixture'` and
 * `connectorId: 'verification-local-pilot'`. It is constructed only by the pilot
 * composition root, never selected from an environment variable inside the runtime.
 *
 * What it guarantees:
 * - a challenge is bound to one company, case and verification id, and only the contact
 *   recorded for the subject can receive it;
 * - the answer comes from configuration, is compared in constant time, and is never
 *   stored, returned, echoed in a hint or written to a transcript;
 * - the challenge handle is derived from the verification id, so a restarted process can
 *   still answer a challenge it issued before the restart.
 *
 * What it does not do: deliver an SMS or make a call. A delivery is a local log line and a
 * masked hint. Provider-backed evidence for the identity gate stays pending.
 */

export const LOCAL_VERIFICATION_CONNECTOR_ID = 'verification-local-pilot';

export interface VerificationRuntimeRecord {
  readonly verificationId: string;
  readonly companyId: string;
  readonly caseId: string | null;
  readonly channelAddress: ChannelAddress;
  readonly challengeHandle: string;
  readonly connectorId: string;
}

interface MetadataDocument {
  readonly version: 1;
  readonly records: readonly VerificationRuntimeRecord[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseMetadata(value: unknown): MetadataDocument {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.records)) {
    throw new Error('verification metadata: expected a version 1 document with records');
  }
  return {
    version: 1,
    records: value.records.map((entry) => {
      if (!isRecord(entry)) throw new Error('verification metadata: a record is not an object');
      return {
        verificationId: String(entry.verificationId),
        companyId: String(entry.companyId),
        caseId: entry.caseId === null || entry.caseId === undefined ? null : String(entry.caseId),
        channelAddress: channelAddressSchema.parse(entry.channelAddress),
        challengeHandle: String(entry.challengeHandle),
        connectorId: String(entry.connectorId),
      };
    }),
  };
}

/**
 * C's runtime keeps `channelAddress`, `challengeHandle` and `connectorId` next to the shared
 * verification document. `VerificationRecord` in PostgreSQL has no columns for them yet
 * (assignment B's table), so the pilot keeps them in this side file, keyed by verification
 * id. The shared record remains the authority for status, scope, attempts and expiry.
 */
export class VerificationMetadataStore {
  private readonly file: DurableJsonFile<MetadataDocument>;

  constructor(filePath: string) {
    this.file = new DurableJsonFile<MetadataDocument>({
      filePath,
      parse: parseMetadata,
      empty: () => ({ version: 1, records: [] }),
    });
  }

  async put(record: VerificationRuntimeRecord): Promise<VerificationRuntimeRecord> {
    this.file.update((document) => ({
      version: 1,
      records: [...document.records.filter((entry) => entry.verificationId !== record.verificationId), record],
    }));
    return record;
  }

  async find(companyId: string, verificationId: string): Promise<VerificationRuntimeRecord | null> {
    const record = this.file
      .read()
      .records.find((entry) => entry.verificationId === verificationId && entry.companyId === companyId);
    return record ?? null;
  }
}

function handleFor(verificationId: string): string {
  return `local-pilot-handle:${verificationId}`;
}

/**
 * Length-independent comparison, so a mismatch does not leak the answer's length.
 *
 * The fixture proof port compares its answer with this same rule, so the local fixture has one answer
 * behaviour and not two.
 */
export function constantTimeEquals(left: string, right: string): boolean {
  const length = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;
  for (let index = 0; index < length; index += 1) {
    difference |= (left.charCodeAt(index) | 0) ^ (right.charCodeAt(index) | 0);
  }
  return difference === 0;
}

export interface LocalPilotVerificationOptions {
  readonly code: string;
  readonly deliveryAddress: ChannelAddress;
  readonly now?: () => string;
  /** Where the local delivery note is written. Defaults to the process log. */
  readonly log?: (line: string) => void;
}

export function createLocalPilotVerificationProvider(
  options: LocalPilotVerificationOptions,
): VerificationProvider {
  const now = options.now ?? (() => new Date().toISOString());
  const log = options.log ?? ((line: string) => console.log(line));

  function sameAddress(left: ChannelAddress, right: ChannelAddress): boolean {
    return left.channel === right.channel && left.address === right.address;
  }

  return {
    connectorId: LOCAL_VERIFICATION_CONNECTOR_ID,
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
      if (!sameAddress(command.deliveryAddress, options.deliveryAddress)) {
        return {
          status: 'rejected',
          observedAt,
          error: {
            code: 'delivery_failed',
            detail: 'the local simulator only delivers to the contact recorded for the subject',
            retryable: false,
          },
        };
      }
      log(
        `concierge verification: local simulator issued challenge ${command.verificationId} for case ${command.caseId} (no message was sent externally)`,
      );
      return {
        status: 'started',
        challengeHandle: handleFor(command.verificationId),
        deliveryHint: maskChannelAddress(options.deliveryAddress),
        observedAt,
      };
    },

    async checkChallenge(
      command: CheckChallengeCommand,
      context: VerificationConnectorContext,
    ): Promise<CheckChallengeResult> {
      const observedAt = now();
      if (
        context.verificationId !== command.verificationId ||
        context.companyId !== command.companyId ||
        command.challengeHandle !== handleFor(command.verificationId)
      ) {
        return {
          status: 'unavailable',
          observedAt,
          error: {
            code: 'challenge_unknown',
            detail: 'no local challenge matches this handle',
            retryable: false,
          },
        };
      }
      return constantTimeEquals(command.response.trim(), options.code)
        ? { status: 'matched', observedAt }
        : { status: 'mismatched', observedAt };
    },

    async cancelChallenge(command: CancelChallengeCommand): Promise<void> {
      if (command.challengeHandle !== handleFor(command.verificationId)) {
        throw new Error('no local challenge matches this handle');
      }
    },
  };
}

/** Opaque id for a fresh local audit context; used only for correlation logging. */
export function localCorrelationId(): string {
  return `local-${randomUUID()}`;
}
