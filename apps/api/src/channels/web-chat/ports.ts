import type { ChatMessageView, ChatOption, ChatSession, WebChatApi } from '@teekirol/integrations';
import type {
  ActionKind,
  CaseSnapshot,
  InboundMessage,
  Operation,
  OutboundMessage,
  Verification,
} from '@teekirol/shared-types';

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
    }
  | { readonly kind: 'visible'; readonly snapshot: CaseSnapshot; readonly options: readonly ChatOption[] };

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
 * `accept` runs after the delivery record accepted the message, so it is called at most
 * once per delivery. It may reply immediately. `verify` and `confirm` are explicit customer
 * decisions and must re-check identity, scope and the current parameters; the channel only
 * forwards what the customer submitted.
 */
export interface ChatCaseGateway {
  load(input: { readonly session: ChatSession; readonly now: string }): Promise<ChatConversationState>;
  accept(message: InboundMessage): Promise<{ readonly reply?: OutboundMessage }>;
  verify(input: {
    readonly session: ChatSession;
    readonly caseId: string;
    readonly action: ActionKind;
    readonly resourceId?: string;
    readonly code: string;
    readonly now: string;
  }): Promise<ChatVerificationResult>;
  confirm(input: {
    readonly session: ChatSession;
    readonly caseId: string;
    readonly proposalId: string;
    readonly parametersDigest: string;
    readonly now: string;
  }): Promise<ChatConfirmationResult>;
  /**
   * The transcript this session may read, used while a case is still locked.
   *
   * Optional so a gateway can omit it; without it a locked conversation shows no history.
   */
  transcript?(session: ChatSession): Promise<readonly ChatMessageView[]>;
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

/** The HTTP surface this channel implements, named so J can check the route is complete. */
export type WebChatEndpoints = Pick<
  WebChatApi,
  'startChatSession' | 'loadConversation' | 'sendMessage' | 'submitVerification' | 'confirmAction'
>;
