import { chatSessionSchema, type ChatSession, type ChatSessionStore } from '@teekirol/integrations';

import { DurableJsonFile } from './durable-json.js';

/**
 * Durable browser chat sessions.
 *
 * Session state must survive an API restart: the customer's cookie is the only thing that
 * proves which conversation a message belongs to, and a restart that forgets the session
 * would strand the case behind a cookie the API no longer recognises. The session is not
 * identity evidence for a case — it only names the conversation.
 *
 * Sessions are stored keyed by id in one local JSON file (see `durable-json.ts` for why
 * this is a pilot aid rather than a database table).
 */

interface SessionDocument {
  readonly version: 1;
  readonly sessions: readonly ChatSession[];
}

function parseDocument(value: unknown): SessionDocument {
  if (typeof value !== 'object' || value === null) throw new Error('chat sessions: not an object');
  const candidate = value as { version?: unknown; sessions?: unknown };
  if (candidate.version !== 1) throw new Error('chat sessions: unsupported version');
  if (!Array.isArray(candidate.sessions)) throw new Error('chat sessions: sessions must be an array');
  return {
    version: 1,
    sessions: candidate.sessions.map((session) => chatSessionSchema.parse(session)),
  };
}

export class DurableChatSessionStore implements ChatSessionStore {
  private readonly file: DurableJsonFile<SessionDocument>;

  constructor(filePath: string) {
    this.file = new DurableJsonFile<SessionDocument>({
      filePath,
      parse: parseDocument,
      empty: () => ({ version: 1, sessions: [] }),
    });
  }

  async create(session: ChatSession): Promise<ChatSession> {
    const parsed = chatSessionSchema.parse(session);
    this.file.update((document) => {
      const sessions = document.sessions.filter((entry) => entry.sessionId !== parsed.sessionId);
      return { version: 1, sessions: [...sessions, parsed] };
    });
    return parsed;
  }

  async find(sessionId: string): Promise<ChatSession | null> {
    const document = this.file.read();
    return document.sessions.find((session) => session.sessionId === sessionId) ?? null;
  }

  async attachCase(sessionId: string, caseId: string): Promise<ChatSession | null> {
    let attached: ChatSession | null = null;
    this.file.update((document) => ({
      version: 1,
      sessions: document.sessions.map((session) => {
        if (session.sessionId !== sessionId) return session;
        attached = chatSessionSchema.parse({ ...session, caseId });
        return attached;
      }),
    }));
    return attached;
  }

  /** The session a channel address speaks as; the address is derived from the session id. */
  async findByAddress(address: string): Promise<ChatSession | null> {
    return this.file.read().sessions.find((session) => session.address === address) ?? null;
  }

  /** Sessions attached to one case, used to resume the conversation that started it. */
  async forCase(caseId: string): Promise<readonly ChatSession[]> {
    return this.file.read().sessions.filter((session) => session.caseId === caseId);
  }
}
