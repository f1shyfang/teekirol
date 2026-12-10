import { buildTrustedOutreachCallback } from '@teekirol/integrations/outreach';
import type { TrustedOutreachCallback } from '@teekirol/shared-types';
import type { ReplyIntakeResult } from '@teekirol/workflow-engine/coordination';

import {
  verifyMerchantCallback,
  type MerchantCallbackConfig,
  type MerchantCallbackRequest,
  type MerchantCallbackResult,
} from './callback.js';
import type { FailpointGate } from './failpoint.js';

/**
 * The fixture merchant callback handler.
 *
 * It couples three things in the order the specification requires: authentication over the
 * raw bytes, one normalisation into the coordinator's narrow trusted envelope, and intake.
 * The route above it only maps outcomes onto status codes, so no customer channel, account
 * link or case intake can be reached from this path — a callback can resolve evidence for
 * an inquiry that already exists and nothing else.
 *
 * The reply body is read once, classified once and then dropped: what crosses into the
 * coordinator is an enumerated answer or the opaque unsupported marker, an opaque handle,
 * the authenticated merchant principal, the thread reference and the server receipt time.
 * A prose reply, an instruction, a URL or a request to pay is not an answer: it still goes
 * to intake, which records the durable review. Answering the provider straight from here
 * would acknowledge a message the case has no record of.
 */
export interface MerchantCallbackOutcome {
  readonly status: 'accepted' | 'duplicate' | 'quarantined';
  readonly detail: string;
}

export type MerchantCallbackReception =
  | { readonly kind: 'rejected'; readonly status: 400 | 401 | 413; readonly code: string; readonly detail: string }
  | { readonly kind: 'handled'; readonly outcome: MerchantCallbackOutcome };

export interface MerchantCallbackHandler {
  receive(request: MerchantCallbackRequest): Promise<MerchantCallbackReception>;
}

/**
 * Run intake, and tell a permanent id conflict apart from a real failure.
 *
 * The store refuses a provider event id that is already bound to other bytes. That refusal
 * is permanent, so it is reported as a rejection; anything else propagates and becomes a
 * 5xx, which is the only answer that asks a provider to retry.
 */
async function ingestWithConflictHandling(
  ingest: ReplyIngest,
  callback: TrustedOutreachCallback,
  content: ReplyContent,
): Promise<ReplyIntakeResult | { readonly kind: 'conflict' }> {
  try {
    return await ingest(callback, content);
  } catch (error) {
    const code = (error as { readonly code?: unknown }).code;
    if (code === 'conflict') return { kind: 'conflict' };
    // A guard that could not decide is not a permanent refusal: nothing was recorded, so the
    // error propagates and the route answers 5xx, which is what asks the provider to retry.
    throw error;
  }
}

/**
 * The authenticated body and the measured envelope it was signed over.
 *
 * `envelopeBytes` is the real byte length of the exact bytes the signature covered, so the
 * guard refuses an oversized or padded delivery on its true size while the decision covers
 * only the text admitted. `text` is ephemeral: the coordinator decides it and drops it.
 */
interface ReplyContent {
  readonly text: string;
  readonly envelopeBytes: number;
}

/** Intake, with the authenticated body handed to the guard and nothing else. */
type ReplyIngest = (
  callback: TrustedOutreachCallback,
  content: ReplyContent,
) => Promise<ReplyIntakeResult>;

/** The measured size of the exact bytes received, which is what the signature covered. */
function envelopeBytesOf(rawBody: Uint8Array | string | undefined): number {
  if (rawBody === undefined) return 0;
  return typeof rawBody === 'string' ? new TextEncoder().encode(rawBody).length : rawBody.length;
}

export function createMerchantCallbackHandler(options: {
  readonly config: MerchantCallbackConfig;
  /** The configured company: the tenant is this deployment's, never the caller's. */
  readonly companyId: string;
  readonly ingest: ReplyIngest;
  /** Wake due work and project the result; called only after a recorded reply. */
  readonly afterReply: (evidenceId: string | undefined) => Promise<void>;
  readonly failpoint: FailpointGate;
  readonly now: () => string;
  readonly log?: (line: string) => void;
}): MerchantCallbackHandler {
  const log = options.log ?? ((line: string) => console.log(line));

  return {
    async receive(request: MerchantCallbackRequest): Promise<MerchantCallbackReception> {
      // One server time for this callback: it authenticates the freshness window and it is
      // the receipt time the coordinator compares against the deadline, so a payload cannot
      // backdate itself out of expiry.
      const now = options.now();
      const verified: MerchantCallbackResult = verifyMerchantCallback(options.config, request, now);
      if (verified.kind === 'rejected') {
        return {
          kind: 'rejected',
          status: verified.status,
          code: verified.code,
          detail: verified.detail,
        };
      }

      // One normalisation, after authentication and before the coordinator: the answer is
      // narrowed here, and the body does not survive this boundary.
      const trusted = buildTrustedOutreachCallback({
        companyId: options.companyId,
        providerAccountRef: verified.payload.accountRef,
        providerEventId: verified.payload.eventId,
        receivedAt: verified.payload.receivedAt,
        serverReceivedAt: now,
        rawPayloadDigest: verified.payloadDigest,
        replyHandle: verified.payload.replyHandle,
        merchantPrincipalRef: verified.payload.merchantPrincipalRef,
        threadRef: verified.payload.threadRef,
        answerText: verified.payload.body,
      });
      if (trusted.kind === 'unsupported') {
        // The authenticated callback could not be normalised, so no field of it can be
        // correlated with a send. The provider is acknowledged so it stops retrying.
        // The event id is an opaque provider key: it is not written to the log.
        log('coordination: a merchant callback could not be normalised');
        return {
          kind: 'handled',
          outcome: { status: 'quarantined', detail: 'The reply could not be read as an answer, so an adviser will check it.' },
        };
      }

      // The exact authenticated body and the measured envelope it was signed over. The guard
      // decides the text inside the coordinator's case-lock transaction and keeps only its
      // verdict; this handler never logs the event id or the body.
      const result = await ingestWithConflictHandling(options.ingest, trusted.callback, {
        text: verified.payload.body,
        envelopeBytes: envelopeBytesOf(request.rawBody),
      });
      if (result.kind === 'conflict') {
        // The provider event id is already recorded with different bytes. That is a
        // permanent refusal, not a transient failure: answering 5xx would ask the provider
        // to retry a message that can never be accepted under this id.
        log('coordination: a callback reuses a provider event id for other bytes');
        return {
          kind: 'rejected',
          status: 400,
          code: 'payload_conflict',
          detail: 'This provider event was already recorded for different content.',
        };
      }
      switch (result.kind) {
        case 'recorded':
          await options.failpoint.reached('after_intake_before_join');
          await options.afterReply(result.evidenceId);
          await options.failpoint.reached('after_publication_before_ack');
          return {
            kind: 'handled',
            outcome: {
              status: 'accepted',
              detail: 'The merchant answer was recorded with its source.',
            },
          };
        case 'duplicate':
          return {
            kind: 'handled',
            outcome: { status: 'duplicate', detail: 'This provider event was already recorded.' },
          };
        case 'quarantined':
          return {
            kind: 'handled',
            outcome: { status: 'quarantined', detail: result.reason },
          };
        case 'unmatched':
          return {
            kind: 'handled',
            outcome: {
              status: 'quarantined',
              detail: 'The reply does not belong to an open question, so an adviser will check it.',
            },
          };
      }
    },
  };
}
