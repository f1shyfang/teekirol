import { isMessageId } from './headers.js';
import type { EmailSentMessage, EmailThreadStore, EmailThreadingOutcome } from './ports.js';

/**
 * Reply threading.
 *
 * A reply is only threaded under a message this adapter sent for the same company and the
 * same case. The `inReplyToMessageId` on an outbound message is an internal message id,
 * never a provider header, so a value that arrives from outside (a customer reply header, a
 * stale record, another case) cannot move a reply into a different conversation. When the
 * reference cannot be resolved the reply starts a new thread and reports the ignored
 * reference instead of guessing.
 */

export interface ThreadingResolution {
  readonly outcome: EmailThreadingOutcome;
  readonly headers: Readonly<Record<string, string>>;
  /** Subject of the message being replied to, when one was found. */
  readonly previousSubject?: string;
}

export interface ResolveThreadingInput {
  readonly threads: EmailThreadStore;
  readonly companyId: string;
  readonly caseId: string;
  readonly inReplyToMessageId?: string;
  /** Maximum Message-IDs kept in `References`. Default 10, per RFC 5322 guidance. */
  readonly maxReferences?: number;
}

export async function resolveThreading(input: ResolveThreadingInput): Promise<ThreadingResolution> {
  const { threads, companyId, caseId, inReplyToMessageId } = input;
  const maxReferences = input.maxReferences ?? 10;

  if (inReplyToMessageId === undefined) {
    return { outcome: { mode: 'new_thread' }, headers: {} };
  }

  const parent = await threads.findSentMessage(companyId, caseId, inReplyToMessageId);
  if (parent === null || !isMessageId(parent.providerMessageId)) {
    return {
      outcome: { mode: 'new_thread', ignoredReference: inReplyToMessageId },
      headers: {},
    };
  }

  const references = [parent.providerMessageId].slice(0, maxReferences);
  return {
    outcome: { mode: 'reply', inReplyTo: parent.providerMessageId, references },
    headers: {
      'In-Reply-To': parent.providerMessageId,
      References: references.join(' '),
    },
    previousSubject: parent.subject,
  };
}

/**
 * In-memory thread store for tests and for a single-process composition.
 *
 * Entries are keyed by company, case and message id, so a lookup can only find a message
 * that was sent inside that company's case. Production uses a table with the same key.
 */
export class InMemoryEmailThreadStore implements EmailThreadStore {
  private readonly sent = new Map<string, EmailSentMessage>();

  private static key(companyId: string, caseId: string, messageId: string): string {
    return `${companyId}|${caseId}|${messageId}`;
  }

  async findSentMessage(companyId: string, caseId: string, messageId: string): Promise<EmailSentMessage | null> {
    return this.sent.get(InMemoryEmailThreadStore.key(companyId, caseId, messageId)) ?? null;
  }

  async recordSentMessage(message: EmailSentMessage): Promise<void> {
    const key = InMemoryEmailThreadStore.key(message.companyId, message.caseId, message.messageId);
    if (this.sent.has(key)) return;
    this.sent.set(key, message);
  }

  /** Every message recorded for a case, in insertion order. */
  listForCase(companyId: string, caseId: string): EmailSentMessage[] {
    return [...this.sent.values()].filter(
      (message) => message.companyId === companyId && message.caseId === caseId,
    );
  }
}
