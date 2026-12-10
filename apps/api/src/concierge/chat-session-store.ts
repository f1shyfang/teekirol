import { chatSessionSchema, verificationSubmissionRefSchema, type ChatSession, type ChatSessionStore } from '@teekirol/integrations';
import { actionKindSchema, timestampSchema, uuidSchema } from '@teekirol/shared-types';
import { z } from 'zod';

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

/**
 * One customer retry of a proof attempt this API settled but could not finish.
 *
 * Settlement and the held turn commit separately, so an attempt can succeed and still leave
 * the turn it resumed unprocessed. The customer's own opaque submission reference is kept
 * beside the exact challenge it belongs to, so a fresh page load can offer the same idempotent
 * retry instead of stranding the turn. No proof material and no case, verification or resource
 * grant is stored here: the record is a routing reference the gateway re-authorizes on every
 * read. It is never part of the session contract or of a response session view.
 */
export const pendingProofRetrySchema = z
  .object({
    /** The conversation that made the attempt. */
    sessionId: z.string().min(1).max(96),
    /** The address that attempt was presented from; a retry must present it again. */
    address: z.string().min(1).max(200),
    /** The case the challenge was started for. */
    caseId: uuidSchema,
    action: actionKindSchema,
    /** The browser's own reference for exactly one submission. */
    submissionId: verificationSubmissionRefSchema,
    /** The challenge that submission was made against. */
    verificationId: uuidSchema,
    /** The challenge deadline at the moment of the attempt; the retry respects it. */
    expiresAt: timestampSchema,
    recordedAt: timestampSchema,
  })
  .strict();

export type PendingProofRetry = z.infer<typeof pendingProofRetrySchema>;

interface SessionDocument {
  readonly version: 1;
  readonly sessions: readonly ChatSession[];
  readonly pendingProofRetries: readonly PendingProofRetry[];
}

function parseDocument(value: unknown): SessionDocument {
  if (typeof value !== 'object' || value === null) throw new Error('chat sessions: not an object');
  const candidate = value as { version?: unknown; sessions?: unknown; pendingProofRetries?: unknown };
  if (candidate.version !== 1) throw new Error('chat sessions: unsupported version');
  if (!Array.isArray(candidate.sessions)) throw new Error('chat sessions: sessions must be an array');
  // A document written before retry metadata existed simply has none.
  const retries = candidate.pendingProofRetries ?? [];
  if (!Array.isArray(retries)) throw new Error('chat sessions: pending retries must be an array');
  return {
    version: 1,
    sessions: candidate.sessions.map((session) => chatSessionSchema.parse(session)),
    pendingProofRetries: retries.map((retry) => pendingProofRetrySchema.parse(retry)),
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
      empty: () => ({ version: 1, sessions: [], pendingProofRetries: [] }),
    });
  }

  async create(session: ChatSession): Promise<ChatSession> {
    const parsed = chatSessionSchema.parse(session);
    this.file.update((document) => {
      if (document.sessions.some((entry) => entry.sessionId === parsed.sessionId || entry.address === parsed.address)) {
        throw new Error('Chat session id or address is already registered');
      }
      return { ...document, sessions: [...document.sessions, parsed] };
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
      ...document,
      sessions: document.sessions.map((entry) => entry === session ? attached : entry),
    });
    return attached;
  }

  /** Resolves the unique session that speaks as a channel address. */
  async findByAddress(address: string): Promise<ChatSession | null> {
    return findUnambiguousSession(this.file.read().sessions, 'address', address);
  }

  /**
   * The retry this conversation may still present, whatever challenge it was recorded for.
   *
   * The store answers only for the session the caller names; whether the record still applies
   * to the case, challenge, address and deadline in force is decided where they are read.
   */
  async pendingProofRetry(sessionId: string): Promise<PendingProofRetry | null> {
    const { pendingProofRetries } = this.file.read();
    return pendingProofRetries.find((retry) => retry.sessionId === sessionId) ?? null;
  }

  /**
   * Remember one authorized proof attempt before it is presented.
   *
   * A conversation keeps at most one such record: it always describes the attempt in progress,
   * and a fresh challenge for the same conversation replaces the one it supersedes. The record
   * is validated before it is stored, so a malformed or unbounded reference never reaches disk.
   */
  async recordPendingProofRetry(retry: PendingProofRetry): Promise<PendingProofRetry> {
    const parsed = pendingProofRetrySchema.parse(retry);
    this.file.update((document) => ({
      ...document,
      pendingProofRetries: [
        ...document.pendingProofRetries.filter((entry) => entry.sessionId !== parsed.sessionId),
        parsed,
      ],
    }));
    return parsed;
  }

  /**
   * Forget the record for exactly this submission of exactly this challenge.
   *
   * Matching both references is what keeps a later, distinct submission from clearing the
   * attempt still in progress: a record naming another challenge or another submission is left
   * untouched, and a call that matches nothing writes nothing.
   */
  async settlePendingProofRetry(input: {
    readonly sessionId: string;
    readonly verificationId: string;
    readonly submissionId: string;
  }): Promise<void> {
    const document = this.file.read();
    const remaining = document.pendingProofRetries.filter((entry) =>
      entry.sessionId !== input.sessionId ||
      entry.verificationId !== input.verificationId ||
      entry.submissionId !== input.submissionId,
    );
    if (remaining.length === document.pendingProofRetries.length) return;
    this.file.write({ ...document, pendingProofRetries: remaining });
  }

  /** Sessions attached to one case, used to resume the conversation that started it. */
  async forCase(caseId: string): Promise<readonly ChatSession[]> {
    const { sessions } = this.file.read();
    return sessions.filter((session) =>
      session.caseId === caseId && findUnambiguousSession(sessions, 'sessionId', session.sessionId) !== null,
    );
  }
}
