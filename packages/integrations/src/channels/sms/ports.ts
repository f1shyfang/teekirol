import type { ChannelContentGuard } from '@teekirol/guardrails';
import type {
  SmsConsentPurpose,
  SmsEndpoint,
  SmsInboundTurn,
  SmsProviderSendRequest,
  SmsProviderSendResponse,
  SmsReceiptNotice,
  SmsReplyInstruction,
} from './types.js';

/**
 * Ports the SMS channel needs from the composition root (assignment J).
 *
 * Everything here is supplied, never imported from a vendor or a database: the package
 * has no provider SDK, no Node built-in and no stored credential. `README.md` documents
 * each method's contract; the tests exercise the same interfaces with fakes.
 */

export interface SmsClock {
  /** Current instant, RFC 3339 with an explicit offset. */
  now(): string;
}

/**
 * Resolves the provisioned endpoint a callback arrived on.
 *
 * Returning `null` means the callback is for a number this deployment does not own; the
 * adapter refuses it rather than guessing a company. Endpoint selection is by path or
 * route parameter, never by the sender's number.
 */
export interface SmsEndpointDirectory {
  findByEndpointId(endpointId: string): Promise<SmsEndpoint | null>;
}

/**
 * Supplies a callback signing secret by reference.
 *
 * The adapter records only `secretId`. Implementations read from the deployment's secret
 * manager; nothing in this repository holds a credential.
 */
export interface SmsSigningSecretResolver {
  resolve(secretId: string): Promise<string | null>;
}

/**
 * HMAC-SHA256 over UTF-8, returned as lowercase hex.
 *
 * A port so the package stays free of Node built-ins and so a Rust or Python callback
 * front end can sign for the same endpoints. `apps/api` wires `node:crypto`; the package
 * tests use a documented stand-in and the API tests pin the real one to RFC 4231 vectors.
 */
export interface SmsHmac {
  computeHex(input: { readonly secret: string; readonly message: string }): Promise<string>;
}

/**
 * Rejects a replayed callback.
 *
 * A provider retry and a captured callback look identical except for the nonce, so the
 * nonce must be consumed exactly once within the signature's validity window.
 */
export interface SmsReplayGuard {
  use(input: {
    readonly providerId: string;
    readonly secretId: string;
    readonly nonce: string;
    readonly issuedAt: string;
  }): Promise<'first_use' | 'replayed'>;
}

/**
 * The conversation layer: everything downstream of an authenticated, deduplicated
 * message — case lookup or creation, identity, AI proposal, policy, execution and the
 * reply text.
 *
 * `respond` is idempotent for the delivery identity it is given, and that is a required part
 * of this contract rather than an optimisation:
 *
 * - `turn.deliveryKey` (derived from the authenticated company, number and provider message
 *   id) names one accepted delivery, and `turn.message.messageId` is derived from that same
 *   scope, so a retry of the same callback presents the same identity rather than a new one.
 * - A callback that is retried after the delivery was recorded but before the work was
 *   finished — a restart, a worker crash, an exception inside this method — calls `respond`
 *   again with that same identity. An implementation must therefore return the same
 *   instruction it returned before, or resume the same pending step, instead of creating a
 *   second case event, proposal or reply instruction.
 * - It may write to the case; it must not send an SMS itself, because sending is the
 *   channel's job and the channel owns the single dispatch attempt.
 *
 * A port that cannot be idempotent cannot be composed here: the intake is completed only
 * after `respond` returns, so a completed intake is what stops the retry, and a crash in
 * between is exactly the case this contract covers.
 */
export interface SmsConversationPort {
  respond(turn: SmsInboundTurn): Promise<SmsReplyInstruction>;
  /** Records a sent, failed or queued reply on the case. Optional. */
  recordOutbound?(turn: SmsInboundTurn, reply: ReplyRecord): Promise<void>;
  /** Applies a delivery receipt to a queued outbound message. Optional. */
  recordReceipt?(notice: SmsReceiptNotice): Promise<void>;
}

export interface ReplyRecord {
  readonly purpose: SmsConsentPurpose;
  readonly outbound: {
    readonly messageId: string;
    readonly status: 'queued' | 'sent' | 'failed';
    readonly providerMessageId?: string;
  };
}

/** Sends the prepared provider request. The only network port in this package. */
export interface SmsOutboundTransport {
  send(request: SmsProviderSendRequest, endpoint: SmsEndpoint): Promise<SmsProviderSendResponse>;
}

/** The delivery ledger. Defaults to assignment A's `TransactionalRepository` boundaries. */
export interface SmsDeliveryLedger {
  record(input: SmsDeliveryRecordInput): Promise<SmsDeliveryRecordResult>;
}

export interface SmsDeliveryRecordInput {
  readonly companyId: string;
  /**
   * The provisioned endpoint the provider id was issued for. A provider id is only unique per
   * endpoint, so it is part of the delivery identity: the same id from the same sender to two of
   * our numbers is two deliveries.
   */
  readonly endpointRef: string;
  readonly messageId: string;
  readonly channelAddress: { readonly channel: 'sms'; readonly address: string };
  readonly deliveryId: string;
  readonly receivedAt: string;
}

export type SmsDeliveryRecordResult =
  | { readonly kind: 'accepted'; readonly messageId: string }
  | { readonly kind: 'duplicate'; readonly messageId: string; readonly firstReceivedAt: string };

/** Everything one workflow instance is given. */
export interface SmsChannelDependencies {
  readonly clock: SmsClock;
  readonly endpoints: SmsEndpointDirectory;
  readonly secrets: SmsSigningSecretResolver;
  readonly hmac: SmsHmac;
  readonly replay: SmsReplayGuard;
  readonly conversation: SmsConversationPort;
  readonly transport: SmsOutboundTransport;
  readonly ledger: SmsDeliveryLedger;
  /**
   * The platform content guard. An adapter without one refuses every inbound message and
   * every reply rather than processing or sending unchecked content.
   */
  readonly guard?: ChannelContentGuard;
}
