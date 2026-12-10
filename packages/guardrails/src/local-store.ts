import { canonicalJson } from '@teekirol/shared-types';
import type {
  GuardDecision,
  GuardQuoteBinding,
  GuardSettingsRevision,
} from '@teekirol/shared-types';

import type {
  GuardDecisionPage,
  GuardDecisionQuery,
  GuardDecisionStore,
  GuardFingerprintRow,
  GuardFingerprintStore,
  GuardInboxCheckpointInput,
  GuardInboxStore,
  GuardIntentRecord,
  GuardIntakeRecord,
  GuardOutboxIntentInput,
  GuardOutboxQuery,
  GuardOutboxStore,
  GuardQuoteBindingStore,
  GuardScope,
  GuardSettingsStore,
  GuardUnitOfWork,
} from './ports.js';

/**
 * In-memory guard store for local tests and fixture runs.
 *
 * A transaction copies the whole state, runs the work against the copy and swaps it in only
 * if the work returns. A throw therefore leaves no decision, checkpoint, intent or claim
 * behind — the same all-or-nothing behaviour the PostgreSQL adapter gets from one database
 * transaction.
 *
 * Transactions are serialized through a queue. A copy-and-swap that could interleave two
 * awaits would silently drop one writer's rows, which is exactly the lost update a real
 * database prevents. Serializing makes the local adapter honest about isolation.
 *
 * This implementation is deliberately not a production store: it keeps state in the process
 * and has no retention or grant enforcement. `@teekirol/db` provides the durable equivalent
 * and is the only adapter the composition ships.
 */

interface LocalState {
  readonly settings: Map<string, Map<number, GuardSettingsRevision>>;
  readonly active: Map<string, number>;
  readonly decisions: GuardDecision[];
  readonly inbox: Map<string, GuardIntakeRecord>;
  readonly outbox: Map<string, GuardIntentRecord>;
  readonly fingerprints: Map<string, GuardFingerprintRow>;
  readonly quotes: Map<string, GuardQuoteBinding>;
}

function inboxKey(companyId: string, channel: string, deliveryRef: string): string {
  return `${companyId}\u001f${channel}\u001f${deliveryRef}`;
}

function outboxKey(companyId: string, logicalRequestId: string): string {
  return `${companyId}\u001f${logicalRequestId}`;
}

/** One candidate per stable scope: the candidate digest is compared, never part of the key. */
function fingerprintKey(companyId: string, scope: string): string {
  return `${companyId}\u001f${scope}`;
}

function quoteKey(companyId: string, proposalId: string): string {
  return `${companyId}\u001f${proposalId}`;
}

function cloneState(state: LocalState): LocalState {
  return {
    settings: new Map(
      [...state.settings.entries()].map(([companyId, versions]) => [companyId, new Map(versions)]),
    ),
    active: new Map(state.active),
    decisions: state.decisions.map((decision) => structuredClone(decision)),
    inbox: new Map([...state.inbox.entries()].map(([key, value]) => [key, structuredClone(value)])),
    outbox: new Map([...state.outbox.entries()].map(([key, value]) => [key, structuredClone(value)])),
    fingerprints: new Map(state.fingerprints),
    quotes: new Map([...state.quotes.entries()].map(([key, value]) => [key, structuredClone(value)])),
  };
}

function decisionKey(decision: GuardDecision): string {
  return `${decision.companyId}\u001f${decision.logicalRequestId}\u001f${decision.stage}\u001f${decision.evaluationSequence}`;
}

function cursorOf(decision: GuardDecision): string {
  return `${decision.occurredAt}~${decision.decisionId}`;
}

function afterCursor(decision: GuardDecision, cursor: string): boolean {
  const separator = cursor.lastIndexOf('~');
  if (separator < 0) return true;
  const occurredAt = cursor.slice(0, separator);
  const decisionId = cursor.slice(separator + 1);
  if (decision.occurredAt !== occurredAt) return decision.occurredAt > occurredAt;
  return decision.decisionId > decisionId;
}

function assertCompany(actual: string, expected: string, label: string): void {
  if (actual !== expected) throw new Error(`${label} belongs to another company`);
}

function settingsStore(state: LocalState, companyId: string): GuardSettingsStore {
  return {
    async readActive(scopeCompany) {
      assertCompany(scopeCompany, companyId, 'the settings read');
      const revision = state.active.get(companyId);
      if (revision === undefined) return null;
      return state.settings.get(companyId)?.get(revision) ?? null;
    },
    async fence(scopeCompany) {
      // One transaction at a time in this store, so the read that follows cannot be raced by a
      // publication in another transaction.
      assertCompany(scopeCompany, companyId, 'the settings fence');
    },
    async readRevision(scopeCompany, revision) {
      assertCompany(scopeCompany, companyId, 'the settings read');
      return state.settings.get(companyId)?.get(revision) ?? null;
    },
    async listRevisions(scopeCompany, limit = 50) {
      assertCompany(scopeCompany, companyId, 'the settings read');
      const versions = state.settings.get(companyId);
      if (versions === undefined) return [];
      return [...versions.values()]
        .sort((left, right) => right.revision - left.revision)
        .slice(0, Math.min(Math.max(limit, 1), 200));
    },
    async publish({ revision, expectedRevision }) {
      assertCompany(revision.companyId, companyId, 'the settings revision');
      const current = state.active.get(companyId) ?? null;
      const store = state.settings.get(companyId) ?? new Map<number, GuardSettingsRevision>();
      const existing = store.get(revision.revision);
      if (existing !== undefined) {
        return canonicalJson(existing) === canonicalJson(revision)
          ? { kind: 'duplicate', revision: existing }
          : { kind: 'conflict', currentRevision: current };
      }
      if (current !== expectedRevision) return { kind: 'conflict', currentRevision: current };
      if (revision.revision !== (current ?? 0) + 1) {
        return { kind: 'conflict', currentRevision: current };
      }
      store.set(revision.revision, structuredClone(revision));
      state.settings.set(companyId, store);
      state.active.set(companyId, revision.revision);
      return { kind: 'published', revision };
    },
  };
}

function decisionStore(state: LocalState, companyId: string): GuardDecisionStore {
  return {
    async append(decision) {
      assertCompany(decision.companyId, companyId, 'the decision');
      const key = decisionKey(decision);
      const existing = state.decisions.find((row) => decisionKey(row) === key);
      if (existing !== undefined) {
        // Equality is the recorded facts, not the derived identifier: two different
        // decisions can share a deterministic id, and a shared id alone is not a replay.
        return canonicalJson(existing) === canonicalJson(decision)
          ? { kind: 'duplicate' }
          : { kind: 'conflict', existing };
      }
      state.decisions.push(structuredClone(decision));
      return { kind: 'appended' };
    },
    async find(scopeCompany, logicalRequestId, stage, evaluationSequence) {
      assertCompany(scopeCompany, companyId, 'the decision read');
      return (
        state.decisions.find(
          (row) =>
            row.companyId === companyId &&
            row.logicalRequestId === logicalRequestId &&
            row.stage === stage &&
            row.evaluationSequence === evaluationSequence,
        ) ?? null
      );
    },
    async findById(scopeCompany, decisionId) {
      assertCompany(scopeCompany, companyId, 'the decision read');
      return (
        state.decisions.find((row) => row.companyId === companyId && row.decisionId === decisionId) ??
        null
      );
    },
    async latest(scopeCompany, logicalRequestId, stage) {
      assertCompany(scopeCompany, companyId, 'the decision read');
      const matching = state.decisions
        .filter(
          (row) =>
            row.companyId === companyId &&
            row.logicalRequestId === logicalRequestId &&
            row.stage === stage,
        )
        .sort((left, right) => left.evaluationSequence - right.evaluationSequence);
      return matching.at(-1) ?? null;
    },
    async list(scopeCompany, query: GuardDecisionQuery = {}): Promise<GuardDecisionPage> {
      assertCompany(scopeCompany, companyId, 'the decision read');
      const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
      let rows = state.decisions
        .filter((row) => row.companyId === companyId)
        .filter((row) => query.caseId === undefined || row.caseId === query.caseId)
        .filter((row) => query.stage === undefined || row.stage === query.stage)
        .sort(
          (left, right) =>
            left.occurredAt.localeCompare(right.occurredAt) ||
            left.decisionId.localeCompare(right.decisionId),
        );
      if (query.cursor !== undefined) rows = rows.filter((row) => afterCursor(row, query.cursor as string));
      const page = rows.slice(0, limit);
      return page.length === limit && rows.length > limit
        ? { decisions: page, nextCursor: cursorOf(page[page.length - 1] as GuardDecision) }
        : { decisions: page };
    },
  };
}

/**
 * The stored checkpoint without its intake life cycle, so a repeated `put` compares the
 * document it was given rather than the completion a later retry recorded beside it.
 */
function checkpointDocument(record: GuardIntakeRecord): GuardInboxCheckpointInput {
  return {
    checkpointId: record.checkpointId,
    companyId: record.companyId,
    logicalRequestId: record.logicalRequestId,
    channel: record.channel,
    deliveryRef: record.deliveryRef,
    ...(record.messageId === undefined ? {} : { messageId: record.messageId }),
    settingsRevision: record.settingsRevision,
    decisionId: record.decisionId,
    fields: record.fields,
    bindingDigest: record.bindingDigest,
    ...(record.deliveryFacts === undefined ? {} : { deliveryFacts: record.deliveryFacts }),
    createdAt: record.createdAt,
  };
}

function inboxStore(state: LocalState, companyId: string): GuardInboxStore {
  return {
    async put(input) {
      assertCompany(input.companyId, companyId, 'the inbox checkpoint');
      const key = inboxKey(input.companyId, input.channel, input.deliveryRef);
      const existing = state.inbox.get(key);
      if (existing !== undefined) {
        return canonicalJson(checkpointDocument(existing)) === canonicalJson(input)
          ? { kind: 'duplicate' }
          : { kind: 'conflict', existing: checkpointDocument(existing) };
      }
      state.inbox.set(key, { ...structuredClone(input), status: 'pending' });
      return { kind: 'stored' };
    },
    async find(scopeCompany, channel, deliveryRef) {
      assertCompany(scopeCompany, companyId, 'the inbox read');
      return state.inbox.get(inboxKey(companyId, channel, deliveryRef)) ?? null;
    },
    async findByLogicalRequest(scopeCompany, logicalRequestId) {
      assertCompany(scopeCompany, companyId, 'the inbox read');
      return (
        [...state.inbox.values()].find(
          (row) => row.companyId === companyId && row.logicalRequestId === logicalRequestId,
        ) ?? null
      );
    },
    async complete(input) {
      assertCompany(input.companyId, companyId, 'the inbox completion');
      const key = inboxKey(input.companyId, input.channel, input.deliveryRef);
      const existing = state.inbox.get(key);
      if (existing === undefined) return { kind: 'not_found' };
      // A completed checkpoint is terminal: only the first completion wins, and a later
      // attempt is told the work is already durable rather than being allowed to run it again.
      if (existing.status === 'completed') return { kind: 'already_completed', record: existing };
      const completed: GuardIntakeRecord = {
        ...existing,
        status: 'completed',
        completedAt: input.completedAt,
        completionToken: input.completionToken,
      };
      state.inbox.set(key, completed);
      return { kind: 'completed', record: completed };
    },
  };
}

function outboxStore(state: LocalState, companyId: string): GuardOutboxStore {
  return {
    async put(input) {
      assertCompany(input.companyId, companyId, 'the outbox intent');
      const key = outboxKey(input.companyId, input.logicalRequestId);
      const existing = state.outbox.get(key);
      if (existing !== undefined) {
        const comparable = (row: GuardOutboxIntentInput) => ({
          channel: row.channel,
          recipient: row.recipient,
          fields: row.fields,
          bindingDigest: row.bindingDigest,
          decisionId: row.decisionId,
          settingsRevision: row.settingsRevision,
        });
        return canonicalJson(comparable(existing)) === canonicalJson(comparable(input))
          ? { kind: 'duplicate' }
          : { kind: 'conflict', existing };
      }
      state.outbox.set(key, { ...structuredClone(input), status: 'pending' });
      return { kind: 'stored' };
    },
    async find(scopeCompany, logicalRequestId) {
      assertCompany(scopeCompany, companyId, 'the outbox read');
      return state.outbox.get(outboxKey(companyId, logicalRequestId)) ?? null;
    },
    async list(scopeCompany, query: GuardOutboxQuery = {}) {
      assertCompany(scopeCompany, companyId, 'the outbox read');
      const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
      return [...state.outbox.values()]
        .filter((row) => row.companyId === companyId)
        .filter((row) => query.channel === undefined || row.channel === query.channel)
        .filter((row) => query.status === undefined || row.status === query.status)
        .sort(
          (left, right) =>
            (left.claimedAt ?? left.createdAt).localeCompare(right.claimedAt ?? right.createdAt) ||
            left.intentId.localeCompare(right.intentId),
        )
        .slice(0, limit);
    },
    async claim(input) {
      assertCompany(input.companyId, companyId, 'the outbox claim');
      const key = outboxKey(input.companyId, input.logicalRequestId);
      const existing = state.outbox.get(key);
      if (existing === undefined) return { kind: 'not_found' };
      // Only a pending intent can be won, so the transition is exactly `pending -> claimed`.
      // A claimed intent stays fenced whether its lease is live or expired: a provider may
      // already hold the message and an expired lease is not evidence of a safe retry. A sent
      // or failed intent is fenced for the same reason. All three go to lookup or operator
      // reconciliation instead of a resend.
      if (existing.status !== 'pending') return { kind: 'already_claimed', intent: existing };
      const claimed: GuardIntentRecord = {
        ...existing,
        status: 'claimed',
        claimToken: input.claimToken,
        claimedAt: input.claimedAt,
        claimExpiresAt: input.leaseExpiresAt,
      };
      state.outbox.set(key, claimed);
      return { kind: 'claimed', intent: claimed };
    },
    async settle(input) {
      assertCompany(input.companyId, companyId, 'the outbox settlement');
      const key = outboxKey(input.companyId, input.logicalRequestId);
      const existing = state.outbox.get(key);
      if (existing === undefined) return { kind: 'not_found' };
      // Only the attempt that holds the recorded claim may say what the provider answered.
      // Anything else — an expired lease from another attempt, a settled scope, a pending
      // intent — is fenced, so a definitive outcome is never attributed to the wrong attempt.
      if (existing.status !== 'claimed' || existing.claimToken !== input.claimToken) {
        return { kind: 'fenced', intent: existing };
      }
      const settled: GuardIntentRecord = { ...existing, status: input.status };
      state.outbox.set(key, settled);
      return { kind: 'settled', intent: settled };
    },
  };
}

function fingerprintStore(state: LocalState, companyId: string): GuardFingerprintStore {
  return {
    async claim(input) {
      assertCompany(input.companyId, companyId, 'the fingerprint');
      const key = fingerprintKey(companyId, input.scope);
      const existing = state.fingerprints.get(key);
      const live = existing !== undefined && Date.parse(existing.expiresAt) > Date.parse(input.now);
      if (live) {
        // A digest recorded under another key version cannot prove this candidate equal: the
        // two were derived with different keys, so the claim is a conflict rather than a match.
        return existing.candidate === input.candidate && existing.keyVersion === input.keyVersion
          ? { kind: 'equal', row: existing }
          : { kind: 'conflict', row: existing };
      }
      const row: GuardFingerprintRow = {
        logicalRequestId: input.logicalRequestId,
        stage: input.stage,
        evaluationSequence: input.evaluationSequence,
        keyVersion: input.keyVersion,
        expiresAt: input.expiresAt,
        candidate: input.candidate,
      };
      state.fingerprints.set(key, row);
      return { kind: 'new' };
    },
    async find(scopeCompany, scope) {
      assertCompany(scopeCompany, companyId, 'the fingerprint read');
      return state.fingerprints.get(fingerprintKey(companyId, scope)) ?? null;
    },
  };
}

function quoteStore(state: LocalState, companyId: string): GuardQuoteBindingStore {
  return {
    async put(binding) {
      assertCompany(binding.companyId, companyId, 'the quote binding');
      const key = quoteKey(binding.companyId, binding.proposalId);
      const existing = state.quotes.get(key);
      if (existing !== undefined) {
        return canonicalJson(existing) === canonicalJson(binding)
          ? { kind: 'duplicate' }
          : { kind: 'conflict', existing };
      }
      state.quotes.set(key, structuredClone(binding));
      return { kind: 'stored' };
    },
    async find(scopeCompany, proposalId) {
      assertCompany(scopeCompany, companyId, 'the quote binding read');
      return state.quotes.get(quoteKey(companyId, proposalId)) ?? null;
    },
  };
}

function buildScope(state: LocalState, companyId: string): GuardScope {
  return {
    settings: settingsStore(state, companyId),
    decisions: decisionStore(state, companyId),
    inbox: inboxStore(state, companyId),
    outbox: outboxStore(state, companyId),
    fingerprints: fingerprintStore(state, companyId),
    quotes: quoteStore(state, companyId),
    // The local store holds no prior-projection mappings: every identifier it records was
    // generated from a natural key, so there is nothing to project away.
    aliases: {
      async publicIds() {
        return new Map();
      },
      async storedIds() {
        return new Map();
      },
    },
  };
}

export interface InMemoryGuardStore {
  readonly unitOfWork: GuardUnitOfWork;
  /** Direct read access for assertions; never used by production wiring. */
  readonly decisions: () => readonly GuardDecision[];
  readonly checkpoints: () => readonly GuardIntakeRecord[];
  readonly intents: () => readonly GuardIntentRecord[];
  readonly quotes: () => readonly GuardQuoteBinding[];
  readonly settings: () => readonly GuardSettingsRevision[];
  /** Restricted witness rows as stored: digests and their window, never a candidate value. */
  readonly fingerprints: () => readonly GuardFingerprintRow[];
  /** Seed a revision directly, as a migration or fixture would. */
  seedRevision(revision: GuardSettingsRevision): void;
}

export function createInMemoryGuardStore(): InMemoryGuardStore {
  let state: LocalState = {
    settings: new Map(),
    active: new Map(),
    decisions: [],
    inbox: new Map(),
    outbox: new Map(),
    fingerprints: new Map(),
    quotes: new Map(),
  };

  // One transaction at a time: a copy-and-swap store that could interleave two awaits would
  // lose the first writer's rows.
  let tail: Promise<void> = Promise.resolve();

  return {
    unitOfWork: {
      async transaction(companyId, work) {
        if (typeof companyId !== 'string' || companyId.length === 0) {
          throw new Error('a company id is required to open a guard transaction');
        }
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const previous = tail;
        tail = previous.then(() => gate);
        await previous;
        try {
          const draft = cloneState(state);
          const result = await work(buildScope(draft, companyId));
          state = draft;
          return result;
        } finally {
          release();
        }
      },
    },
    decisions: () => state.decisions,
    checkpoints: () => [...state.inbox.values()],
    intents: () => [...state.outbox.values()],
    quotes: () => [...state.quotes.values()],
    settings: () => [...state.settings.values()].flatMap((versions) => [...versions.values()]),
    fingerprints: () => [...state.fingerprints.values()],
    seedRevision(revision) {
      const versions = state.settings.get(revision.companyId) ?? new Map<number, GuardSettingsRevision>();
      versions.set(revision.revision, revision);
      state.settings.set(revision.companyId, versions);
      state.active.set(revision.companyId, revision.revision);
    },
  };
}

/** A helper for tests that need to read one company's decisions from the local store. */
export function decisionsFor(store: InMemoryGuardStore, companyId: string): readonly GuardDecision[] {
  return store.decisions().filter((decision) => decision.companyId === companyId);
}
