import { shortTextSchema, timestampSchema, uuidSchema } from '@teekirol/shared-types';
import { z } from 'zod';

import { defaultRandomUuid, type RandomUuid } from './ids.js';

/**
 * A browser chat session.
 *
 * The session proves which browser conversation a message belongs to. It is not
 * identity evidence for a case: a case is only linked to this channel address through
 * a completed scoped verification, which is why nothing here carries authority.
 *
 * The session id is an opaque bearer token held in an `HttpOnly` cookie by the web app.
 * The API is the authority for it, so a client cannot mint a session by guessing a
 * cookie format.
 */
export const chatSessionSchema = z
  .object({
    sessionId: shortTextSchema,
    companyId: uuidSchema,
    /** The `web_chat` channel address this session speaks as. */
    address: shortTextSchema,
    createdAt: timestampSchema,
    authenticatedAt: timestampSchema,
    /** The current case for this conversation. Access still requires case verification. */
    caseId: uuidSchema.optional(),
  })
  .strict();

export type ChatSession = z.infer<typeof chatSessionSchema>;

/** The store the API keeps sessions in; B can back it with PostgreSQL. */
export interface ChatSessionStore {
  /** Registers a new, unique session id and channel address. */
  create(session: ChatSession): Promise<ChatSession>;
  /** Resolves only sessions with an unambiguous id and address binding. */
  find(sessionId: string): Promise<ChatSession | null>;
  /** Records the case this session is handling. */
  attachCase(sessionId: string, caseId: string): Promise<ChatSession | null>;
}

export const CHAT_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{24,96}$/;
export const CHAT_SESSION_ADDRESS_PREFIX = 'chat-session-';

export function isChatSessionId(value: unknown): value is string {
  return typeof value === 'string' && CHAT_SESSION_ID_PATTERN.test(value);
}

/**
 * Issue a session for `companyId`.
 *
 * The channel address uses independent randomness so it can be stored alongside case and
 * message records without exposing information about the bearer token.
 */
export function createChatSession(input: {
  readonly companyId: string;
  readonly createdAt: string;
  readonly sessionId?: string;
  readonly randomUuid?: RandomUuid;
}): ChatSession {
  const randomUuid = input.randomUuid ?? defaultRandomUuid;
  const sessionId = input.sessionId ?? randomUuid();
  if (!isChatSessionId(sessionId)) {
    throw new TypeError('web chat: session ids must be 24-96 url-safe characters');
  }
  return chatSessionSchema.parse({
    sessionId,
    companyId: input.companyId,
    address: `${CHAT_SESSION_ADDRESS_PREFIX}${uuidSchema.parse(randomUuid())}`,
    createdAt: input.createdAt,
    authenticatedAt: input.createdAt,
  });
}

/** Transport header the web app uses to name its session on every API call. */
export const CHAT_SESSION_HEADER = 'x-teekirol-chat-session';
