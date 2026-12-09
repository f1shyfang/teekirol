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

/** A legacy collision makes the whole binding unusable, regardless of case or tenant. */
function findUnambiguousSession(
  sessions: readonly ChatSession[],
  key: 'sessionId' | 'address',
  value: string,
): ChatSession | null {
  const matches = sessions.filter((session) => session[key] === value);
  if (matches.length !== 1) return null;
  const [match] = matches;
  const otherKey = key === 'sessionId' ? 'address' : 'sessionId';
  const collision = sessions.some((session) => session !== match && session[otherKey] === match[otherKey]);
  return collision ? null : match;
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
      if (document.sessions.some((entry) => entry.sessionId === parsed.sessionId || entry.address === parsed.address)) {
        throw new Error('Chat session id or address is already registered');
      }
      return { version: 1, sessions: [...document.sessions, parsed] };
    });
    return parsed;
  }

  async find(sessionId: string): Promise<ChatSession | null> {
    return findUnambiguousSession(this.file.read().sessions, 'sessionId', sessionId);
  }

  async attachCase(sessionId: string, caseId: string): Promise<ChatSession | null> {
    const document = this.file.read();
    const session = findUnambiguousSession(document.sessions, 'sessionId', sessionId);
    if (session === null) return null;
    const attached = chatSessionSchema.parse({ ...session, caseId });
    this.file.write({
      version: 1,
      sessions: document.sessions.map((entry) => entry === session ? attached : entry),
    });
    return attached;
  }

  /** Resolves the unique session that speaks as a channel address. */
  async findByAddress(address: string): Promise<ChatSession | null> {
    return findUnambiguousSession(this.file.read().sessions, 'address', address);
  }

  /** Sessions attached to one case, used to resume the conversation that started it. */
  async forCase(caseId: string): Promise<readonly ChatSession[]> {
    const { sessions } = this.file.read();
    return sessions.filter((session) =>
      session.caseId === caseId && findUnambiguousSession(sessions, 'sessionId', session.sessionId) !== null,
    );
  }
}
