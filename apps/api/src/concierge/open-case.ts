/**
 * The case document a web-chat conversation opens.
 *
 * The legacy booking gateway and the Conversations API's first-case bind open the same shape, so
 * the shape is built once, here, and is pure: no store, no clock, no caller. What stays with each
 * caller is what makes the two paths different — the origin, its evidence and the transaction that
 * commits them — so this builder never states where a case came from.
 *
 * The participant it returns is the case's original customer: it carries the channel address the
 * conversation actually authenticated at and nothing else, so opening a case claims no identity and
 * grants no booking permission.
 */
import { randomUUID } from 'node:crypto';

import type { ChannelAddress, ServiceCase } from '@teekirol/shared-types';

/** The one contract version and opening step every case this store opens records. */
const CONTRACT_VERSION = '1.0';
const OPENING_STEP = { stepId: 'case-opened', step: 'request_opened' } as const;

export interface OpenedCaseDocumentInput {
  readonly companyId: string;
  /** The instant the case opens: its creation, its update and its first confirmed step. */
  readonly now: string;
  readonly workflow: ServiceCase['workflow'];
  readonly summary: string;
  readonly details?: ServiceCase['request']['details'];
  /** The exact channel address the conversation was authenticated at. */
  readonly channelAddress: ChannelAddress;
  /**
   * How long the placeholder verification the case record needs may claim to hold. A real
   * verification replaces it in the step that starts one; nothing here starts one.
   */
  readonly verificationTtlSeconds: number;
}

export interface OpenedCaseDocument {
  /** The new case, ready for `cases.insert` with the origin the caller chose. */
  readonly serviceCase: ServiceCase;
  /** The original customer participant id, which an origin has to name as its evidence. */
  readonly participantId: string;
}

export function openCaseDocument(input: OpenedCaseDocumentInput): OpenedCaseDocument {
  const caseId = randomUUID();
  const participantId = randomUUID();
  return {
    participantId,
    serviceCase: {
      contractVersion: CONTRACT_VERSION,
      caseId,
      companyId: input.companyId,
      status: 'open',
      createdAt: input.now,
      updatedAt: input.now,
      workflow: input.workflow,
      request: {
        summary: input.summary,
        ...(input.details === undefined ? {} : { details: input.details }),
      },
      primaryChannel: 'web_chat',
      owner: { kind: 'automation', claimVersion: 1, automationPaused: false },
      participants: [{ participantId, role: 'customer', channelAddress: input.channelAddress }],
      linkedChannels: [],
      verification: {
        verificationId: randomUUID(),
        status: 'pending',
        expiresAt: new Date(
          Date.parse(input.now) + input.verificationTtlSeconds * 1000,
        ).toISOString(),
      },
      decisions: [],
      pendingActions: [],
      lastConfirmedStep: { ...OPENING_STEP, recordedAt: input.now },
    },
  };
}
