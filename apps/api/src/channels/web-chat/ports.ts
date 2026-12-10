import type {
  ChatIntake,
  ChatOption,
  ChatSession,
  CoordinationView,
  VerificationRequest,
  WebChatApi,
} from '@teekirol/integrations';
import type {
  ActionKind,
  CaseSnapshot,
  Operation,
  Verification,
} from '@teekirol/shared-types';

import type { VerifiedCaseContext } from '../../coordination/ports.js';

/**
 * What the web chat controller needs from the rest of the system.
 *
 * Each port is one interface, implemented by the assignment that owns the behaviour:
 * sessions and delivery deduplication by this channel (B for storage), the case, identity,
 * policy and execution work behind `ChatCaseGateway` (C, D, E and F), and the reply
 * transport by B. Nothing here is imported from another app, so the channel compiles and
 * tests while those are still in flight.
 */

/** Server clock. Injected so tests can move time instead of sleeping. */
export interface ChatClock {
  now(): string;
}

/** A scoped conversation read could not determine the current state. */
export class ChatConversationUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super('Chat is unavailable right now. Try again shortly.', options);
    this.name = 'ChatConversationUnavailableError';
  }
}

/**
 * The conversation state this browser session may see.
 *
 * `locked` exists because a session is not identity evidence: when a case is found for a
 * cookie but this session has not verified for it, the API says a case exists and what it
 * is scoped to, and nothing else.
 */
export type ChatConversationState =
  | { readonly kind: 'no_case' }
  | {
      readonly kind: 'locked';
      readonly caseId: string;
      readonly workflow: CaseSnapshot['case']['workflow'];
      readonly scope: {
        readonly resourceType: string;
        readonly resourceSuffix: string;
        readonly actions: readonly ActionKind[];
      };
      readonly detail: string;
      readonly canRequestNewCode?: boolean;
      readonly retryVerification?: ChatRetryVerification;
    }
  | {
      readonly kind: 'visible';
      readonly snapshot: CaseSnapshot;
      readonly options: readonly ChatOption[];
      readonly retryVerification?: ChatRetryVerification;
    };

/**
 * The customer's own retry of one proof attempt, when this conversation may still present it.
 *
 * It repeats the opaque submission the browser already made, never the proof, and the gateway
 * answers it only for the challenge, case, conversation and address that are current right now.
 * It carries no resource authority of its own: a pending challenge is retried without one, and a
 * settled one is offered only while the session still reads the case and the held turn is
 * unfinished.
 */
export interface ChatRetryVerification {
  readonly caseId: string;
  readonly action: ActionKind;
  readonly submissionId: string;
}

export interface ChatVerificationResult {
  readonly outcome: 'verified' | 'failed' | 'locked' | 'expired' | 'not_available';
  readonly detail: string;
  readonly verification: Verification | null;
  readonly attemptsUsed: number;
  readonly attemptsLimit: number;
  readonly expiresAt: string | null;
}

export interface ChatConfirmationResult {
  readonly outcome: 'confirmed' | 'pending' | 'parameters_changed' | 'blocked';
  readonly detail: string;
  readonly operation: {
    readonly operationId: string;
    readonly status: Operation['status'];
    readonly statusDetail: Operation['statusDetail'];
    readonly externalReference?: string;
    readonly requiresReconciliation: boolean;
  } | null;
  readonly blockedReason: { readonly code: string; readonly detail: string } | null;
}

/**
 * Case, identity, policy, execution and AI work for one web chat conversation.
 *
 * Durable gateways receive retries as well as first submissions. `verify` and `confirm` are explicit customer
 * decisions and must re-check identity, scope and the current parameters; the channel only
 * forwards what the customer submitted.
 */
export interface ChatCaseGateway extends ChatIntake {
  load(input: { readonly session: ChatSession; readonly now: string }): Promise<ChatConversationState>;
  verify(input: VerificationRequest & {
    readonly session: ChatSession;
    readonly now: string;
  }): Promise<ChatVerificationResult>;
  confirm(input: {
    readonly session: ChatSession;
    readonly caseId: string;
    readonly proposalId: string;
    readonly parametersDigest: string;
    readonly now: string;
  }): Promise<ChatConfirmationResult>;
}

/**
 * Injection tokens for the ports above. J maps each token to the owning assignment's
 * implementation when registering the module.
 */
export const WEB_CHAT_SESSION_STORE = Symbol('WEB_CHAT_SESSION_STORE');
export const WEB_CHAT_DELIVERY_REPOSITORY = Symbol('WEB_CHAT_DELIVERY_REPOSITORY');
export const WEB_CHAT_TRANSPORT = Symbol('WEB_CHAT_TRANSPORT');
export const WEB_CHAT_OUTBOUND_LEDGER = Symbol('WEB_CHAT_OUTBOUND_LEDGER');
export const WEB_CHAT_CLOCK = Symbol('WEB_CHAT_CLOCK');
export const WEB_CHAT_COMPANY_ID = Symbol('WEB_CHAT_COMPANY_ID');
export const WEB_CHAT_GATEWAY = Symbol('WEB_CHAT_GATEWAY');
export const WEB_CHAT_COORDINATION = Symbol('WEB_CHAT_COORDINATION');

/**
 * The outreach inquiry panel, when this deployment has it configured.
 *
 * Optional everywhere: without it the conversation response carries no `coordination`
 * field at all, so a deployment with the team flow off — and the fallback development
 * gateway — behaves exactly as before.
 */
export interface ChatCoordinationPanel {
  resolve(input: {
    readonly session: ChatSession;
    readonly caseId: string;
    readonly permission: 'read' | 'write';
    readonly now: string;
  }): Promise<VerifiedCaseContext | null>;
  view(context: VerifiedCaseContext | null): Promise<CoordinationView>;
}

/**
 * The channel claim guard for outbound replies.
 *
 * It is the same scoped guard service the composed pilot uses for every other channel: one
 * decision per exact recipient and exact text, one local dispatch claim before transport
 * I/O. The web chat controller hands it to `sendChatReply`, so the exported send helper
 * cannot reach a transport without a current claim.
 */
export const WEB_CHAT_CLAIM_GUARD = Symbol('WEB_CHAT_CLAIM_GUARD');

/** The HTTP surface this channel implements, named so J can check the route is complete. */
export type WebChatEndpoints = Pick<
  WebChatApi,
  'startChatSession' | 'loadConversation' | 'sendMessage' | 'submitVerification' | 'confirmAction'
>;
