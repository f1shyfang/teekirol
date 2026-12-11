import { createHash, createHmac, randomUUID } from 'node:crypto';

import type { InMemoryBookingProvider } from '@teekirol/integrations';
import {
  InMemoryBookingProvider as InMemoryBookingProviderClass,
  createBookingConnector,
  createHttpBookingProvider,
  pilotBookingSeed,
  type BookingConnector,
  type BookingProvider,
  type HttpFetchLike,
} from '@teekirol/integrations';
import { PrismaClient, createConciergeStore, type ConciergeStore, type IssuanceIntent } from '@teekirol/db';
import { GuardDecisionService, type GuardFingerprintKey, type GuardIdSource } from '@teekirol/guardrails';
import {
  createChannelContentGuard,
  type ChannelContentGuard,
} from '@teekirol/guardrails';

import { createCaseIdentityService } from '../cases/identity-service.js';
import type { ConversationFixtureConfig } from '../conversations/config.js';
import { DATABASE_VARIABLE, checkLoopbackDatabaseUrlFor } from '../conversations/database-url.js';
import { createFixtureIssuanceConnector } from '../conversations/fixture-issuance.js';
import {
  assertIssuanceFixtureIsLocal,
  type ConversationIssuanceFixtureConfig,
} from '../conversations/fixture-issuance-config.js';
import { createPostgresFixtureIssuanceLedger } from '../conversations/fixture-issuance-ledger.js';
import { createFixtureProofConnector } from '../conversations/fixture-proof.js';
import { createPostgresFixtureProofLedger } from '../conversations/fixture-proof-ledger.js';
import {
  assertProofFixtureIsLocal,
  type ConversationProofFixtureConfig,
} from '../conversations/fixture-proof-config.js';
import type {
  ConversationCompletionRepairSummary,
  ConversationContinuationSummary,
  ConversationProofExpirySummary,
  ConversationProofSeams,
} from '../conversations/proof-service.js';
import type { IssuanceLifecycleSummary } from '../conversations/fixture-issuance-lifecycle.js';
import type { ConversationRetentionSummary } from '../conversations/retention-service.js';
import type { ConversationWorkSummary } from '../conversations/work-processor.js';
import type { ConversationAttachedReadFixtureConfig } from '../conversations/fixture-attached-read-config.js';
import { assertAttachedReadFixtureIsLocal } from '../conversations/fixture-attached-read-config.js';
import type { ConversationHeldReplyFixtureConfig } from '../conversations/fixture-held-reply-config.js';
import { assertHeldReplyFixtureIsLocal } from '../conversations/fixture-held-reply-config.js';
import { createAssistantHeldReplyModel } from '../conversations/assistant-held-reply-model.js';
import type { HeldReplyModelPort } from '../conversations/held-reply.js';
import {
  assertConversationsFoundationIsLocal,
  createConversationFoundation,
  probeConversationDatabase,
  type ConversationFoundation,
} from '../conversations/foundation.js';
import type { ChatCoordinationPanel } from '../channels/web-chat/ports.js';
import type { MerchantCallbackHandler } from '../coordination/callback-handler.js';
import type { CoordinationCustomerPort } from '../coordination/ports.js';
import type { CoordinationService } from '../coordination/service.js';
import { createCoordinationWiring } from '../coordination/wiring.js';
import type { CoordinationOperatorPort, OperatorAuthenticator } from '../handoffs/domain/ports.js';
import type { MaintenanceReport as CoordinationMaintenanceReport } from '@teekirol/workflow-engine/coordination';
import type { IdGenerator } from '../cases/ports.js';
import type { AnalyticsOperatorPort } from '../analytics/http/ports.js';
import type { AnalyticsFixtureLedger } from '../analytics/worker.js';
import {
  FIXTURE_AGREEMENT,
  FIXTURE_RUBRIC,
  FIXTURE_TAXONOMY,
  createAnalyticsWiring,
  type AnalyticsTickSummary,
} from '../analytics/wiring.js';
import {
  createLocalBookingFixtureStore,
  type LocalBookingFixtureStore,
} from './booking-fixture-store.js';
import { ConciergeChatGateway } from './chat-gateway.js';
import { DurableChatSessionStore } from './chat-session-store.js';
import { loadConciergeConfig, type ConciergeConfig, type SharedBookingFixtureConfig } from './config.js';
import {
  createExecutionWiring,
  systemClock,
  systemIds,
  type ExecutionWiring,
} from './execution.js';
import { createOperatorWiring, type OperatorWiring } from './operator.js';
import { createPolicyRegistry, createPolicyRepository, ensurePilotPolicy } from './policy.js';
import { createConciergeRepositories, type ConciergeRepositories } from './repositories.js';
import { AssistantClient } from './assistant.js';
import { createBookingFreshnessReader } from './booking-freshness.js';
import { createFixtureBookingFactPort } from './booking-fact-port.js';
import { createLocalPilotVerificationProvider, VerificationMetadataStore } from './verification.js';
import { createWebContentGate, type WebContentGate } from '../guardrails/content-gate.js';
import { GuardDispatchReviewService } from '../guardrails/dispatch-review.service.js';
import { GuardDecisionReadService } from '../guardrails/read.service.js';
import { GuardSettingsService } from '../guardrails/settings.service.js';
import { createBookingEffectGuard } from '../guardrails/effect-guard.js';
import { createOperatorTextGuard } from '../guardrails/operator-text.js';
import { createTranscriptPublication } from '../guardrails/transcript-writer.js';
import { createGuardUnitOfWork } from '../guardrails/unit-of-work.js';

/**
 * The concierge composition root (assignment J).
 *
 * This function is the only place that chooses an implementation. It reads the validated
 * configuration, builds the durable stores, wires the merged modules together, and starts
 * the two periodic jobs the pilot needs: verification expiry and operation recovery. Every
 * later component receives its dependencies explicitly; none of them reads the environment.
 *
 * Topology:
 *
 *   web chat controller → ConciergeChatGateway
 *        → CaseIdentityService (C) → PostgreSQL
 *        → BookingConnector (G) → local fixture simulator (durable JSON)
 *          or, with `CONCIERGE_SHARED_BOOKING_FIXTURE=1`, → shared fixture process over loopback
 *        → AI service (F) over loopback with a service token
 *        → PolicyRegistry (D) → PostgreSQL
 *        → ExecutionService/RecoveryService (E) → PostgreSQL + connector
 *   operator console → OperatorHandoffsModule (I) → the same PostgreSQL records
 *
 * One connector is chosen and passed to every consumer — customer turns, the operator console
 * and the recovery sweep — so the mutation, its operation record and its reconciliation are
 * always the same backend.
 */

export interface ConciergeComposition {
  readonly config: ConciergeConfig;
  readonly store: ConciergeStore;
  readonly repositories: ConciergeRepositories;
  readonly execution: ExecutionWiring;
  readonly operator: OperatorWiring;
  readonly gateway: ConciergeChatGateway;
  readonly sessions: DurableChatSessionStore;
  readonly booking: BookingConnector;
  readonly policyRepository: ReturnType<typeof createPolicyRepository>;
  readonly chat: {
    readonly replies: {
      hasSent(companyId: string, messageId: string): Promise<boolean>;
      recordSent(companyId: string, messageId: string, at: string): Promise<void>;
    };
    readonly transport: {
      readonly transportId: string;
      send(message: import('@teekirol/shared-types').OutboundMessage): Promise<{
        kind: 'sent';
        providerMessageId: string;
        sentAt: string;
      }>;
    };
  };
  readonly clock: { now(): string };
  /** The server-owned content gate every web submission and reply passes through. */
  readonly contentGate: WebContentGate;
  /** The scoped claim guard the standalone reply helper needs before it may send. */
  readonly channelGuard: ChannelContentGuard;
  /**
   * Guard settings administration, the decision read and the parked-dispatch review, mounted by
   * the Nest module behind the same operator session resolver.
   */
  readonly guardrails: {
    readonly settings: GuardSettingsService;
    readonly reads: GuardDecisionReadService;
    /** Parked-dispatch review: claimed attempts whose provider outcome is unknown. */
    readonly dispatches: GuardDispatchReviewService;
  };
  /**
   * The outreach inquiry, or null when no fixture merchant is configured.
   *
   * Absent by default, so an unchanged pilot starts exactly as it did and needs no merchant
   * configuration or credentials.
   */
  readonly coordination: {
    /** The API adapter over the workflow coordinator: PostgreSQL only. */
    readonly service: CoordinationService;
    readonly panel: ChatCoordinationPanel;
    readonly customer: CoordinationCustomerPort;
    readonly operator: CoordinationOperatorPort;
    /** Present only when both callback proofs are configured. */
    readonly callback: MerchantCallbackHandler | null;
  } | null;
  /**
   * The Coach analytics surface, or null when the fixture option is off.
   *
   * It carries the concrete port the routes need: the Nest module registers the analytics
   * controller only when this is present, so an unchanged pilot has no analytics route at
   * all rather than an empty one.
   */
  readonly analytics: {
    readonly port: AnalyticsOperatorPort;
    /**
     * The operator authenticator, extended with the two configured local actor sessions.
     *
     * It is the same authenticator the operator console uses, so one guard answers for both:
     * an ordinary bearer keeps exactly the session it had, and a configured session becomes
     * its own actor with only the cases and grants it was given.
     */
    readonly authenticator: OperatorAuthenticator;
    readonly workerId: string;
  } | null;
  /**
   * The Conversations application foundation, or null when the fixture option is absent.
   *
   * Absent by default, so an unchanged baseline or pilot composes exactly what it did. No HTTP
   * route is mounted for it on this checkpoint.
   */
  readonly conversations: ConversationFoundation | null;  /** One pass of the expiry and recovery sweeps; also run at startup. */
  runMaintenance(): Promise<MaintenanceReport>;
  stop(): Promise<void>;
}

export interface MaintenanceReport {
  readonly expiredVerifications: number;
  readonly recoveredOperations: readonly string[];
  /**
   * The outreach reconciliation pass, kept separate from approval and from new dispatch.
   *
   * Null when no fixture merchant is configured.
   */
  readonly coordination: CoordinationMaintenanceReport | null;
  /**
   * The Coach pass: the fixture seed, the inventory catch-up and the evaluator's own tick.
   *
   * Null unless the fixture analytics option is enabled: capture runs regardless, but
   * nothing is scanned, projected, evaluated or exposed by default.
   */
  readonly analytics: AnalyticsMaintenanceReport | null;
  /**
   * The physical retention pass: the 24-hour disposal and the 30-day retirement.
   *
   * Null unless the programmatic fixture option composed the foundation. It runs ahead of the work
   * drain and every continuation, so expired admissions stop being work before anything reads them,
   * and it reports counts only: no identifier, no address and no deadline.
   */
  readonly conversationsRetention: ConversationRetentionSummary | null;
  /**
   * The local Conversations work pass.
   *
   * Null unless the programmatic fixture option composed the foundation: this pass drains admitted
   * turns through the first-case bind into one prepared issuance intent and contacts nothing.
   */
  readonly conversations: ConversationWorkSummary | null;
  /**
   * The fixture-only issuance lifecycle pass.
   *
   * Null unless the explicit lifecycle fixture composed it: this pass claims the one issue call,
   * activates the challenge and publishes its single prompt.
   */
  readonly conversationsIssuance: IssuanceLifecycleSummary | null;
  /**
   * The fixture-only completion repair pass.
   *
   * Null unless the explicit proof fixture composed it. This pass writes the history a settled grant
   * already earned when the completer that owed it did not commit, and retires the continuation of a
   * window that has closed. It runs before the issuance stage reads the challenge, so the deferral
   * that stage would otherwise perform on the app's own owed work is answered by the repair itself.
   */
  readonly conversationsProofRepair: ConversationCompletionRepairSummary | null;
  /**
   * The fixture-only deadline pass over the app's own counted slots.
   *
   * Null unless the explicit proof fixture composed it. This caller-free pass retires a slot that
   * reached its canonical deadline with the same typed settlement and audited withholding the exact
   * retry writes, so no slot and no held turn is left waiting on a caller who never returns. It runs
   * before the issuance stage reads the challenge, so that stage's deadlined decision is the expiry
   * itself instead of a deferral on a slot nothing else was going to settle. It presents no
   * credential, names no submission, calls no provider and grants nothing.
   */
  readonly conversationsProofExpiry: ConversationProofExpirySummary | null;
  /**
   * The proof continuation pass.
   *
   * Null unless the explicit proof fixture composed it. It reports this pass's own decisions: the held
   * turns it replied to, those it withheld terminally, those it authorized but could not publish, and the
   * candidates they came from. Without the held-reply fixture every candidate is still left queued, so the
   * pause count is then a queue depth and never an effect count.
   */
  readonly conversationsProof: ConversationContinuationSummary | null;
  readonly errors: readonly string[];
}

/**
 * One analytics maintenance pass, as the wiring reported it.
 *
 * A `fenced` pass claimed nothing, which is what shutdown looks like: the queued generations
 * stay queued for the next process instead of being read by a dying one.
 */
export type AnalyticsMaintenanceReport = AnalyticsTickSummary;

export interface ConciergeCompositionOptions {
  readonly config?: ConciergeConfig;
  readonly prisma?: PrismaClient;
  readonly log?: (line: string) => void;
  readonly clock?: { now(): string };
  /**
   * The Conversations fixture option, or absent.
   *
   * Programmatic on purpose: no environment variable of the running pilot can turn the foundation
   * on, and opting in refuses an injected `prisma` client because the validated local DSN must
   * determine the connection.
   */
  readonly conversations?: ConversationFixtureConfig | null;
  /**
   * The explicit programmatic lifecycle fixture, or absent.
   *
   * It opts this composition into the one fixture issue call, its own ledger database and the one
   * verification prompt. It is only meaningful together with `conversations`, and an absent option
   * leaves the preparation-only fixture exactly as it was. No environment variable of the running
   * pilot can turn it on.
   */
  readonly conversationsIssuance?: ConversationIssuanceFixtureConfig | null;
  /**
   * The trusted fixture-only acceptance seam, or absent.
   *
   * A local fixture acceptance run supplies it to stop one dedicated process at the only instant that
   * matters for the accepted-restart case: after the provider's acceptance is durable in its own ledger
   * and before anything activates it. It is called once per accepted issue, it cannot fail the call or
   * change the provider's answer, and it is never supplied by this repository's own composition, by the
   * Nest module or by any environment variable — so no production path has a fault hook, and a
   * composition without it issues, activates and publishes exactly as it would without this option.
   */
  readonly conversationsIssuanceAcceptanceSeam?: ((intent: IssuanceIntent) => Promise<void>) | null;
  /**
   * The explicit programmatic proof fixture, or absent.
   *
   * It opts this composition into the proof-check seam of the same fixture provider: one counted slot
   * before the supplied code is compared, one typed verdict per submission, the bodyless exact retry
   * and the completer. It is only meaningful together with the issuance fixture — the two are one
   * provider — and it is refused unless it names that provider's own ledger and handle key. No
   * environment variable of the running pilot can turn it on, and no route is mounted for it.
   */
  readonly conversationsProof?: ConversationProofFixtureConfig | null;
  /**
   * The trusted fixture-only proof seams, or absent.
   *
   * A local acceptance run supplies them to stop one dedicated process after a counted slot committed
   * and after a provider answer exists. They cannot change an answer, they are never supplied by this
   * repository's own composition, the Nest module or an environment variable, and an absent value
   * leaves the ordinary path with no way to stop between those stages.
   */
  readonly conversationsProofSeams?: ConversationProofSeams | null;
  /**
   * The explicit programmatic attached-read fixture, or absent.
   *
   * It opts this composition into the guarded State/Page application of an attached case: the shared
   * case read authority, the re-checked projection of each message and the opaque cursor. It is only
   * meaningful together with `conversations`, it carries one independent 32-byte cursor key and
   * nothing else, and no environment variable of the running pilot can turn it on. No route is
   * mounted for it: the composition provides the services, and the transport stays disabled.
   */
  readonly conversationsAttachedRead?: ConversationAttachedReadFixtureConfig | null;
  /**
   * The explicit programmatic held-turn reply fixture, or absent.
   *
   * It opts this composition into the one thing a verified held turn still lacked: the final reply. The
   * option carries the model port it must name explicitly — there is no default, so no canned reply and no
   * placeholder worker can compose one — and nothing else: the guarded writer, the shared projection and
   * the trusted directory are this composition's own.
   * It needs the Conversations foundation, the proof fixture and the attached-read fixture, because a
   * continuation only exists once a challenge can be settled and its stored text is re-checked by the same
   * projection a page uses. No environment variable of the running pilot can turn it on, and no route is
   * mounted for it.
   */
  readonly conversationsHeldReply?: ConversationHeldReplyFixtureConfig | null;
}

/**
 * The database the application URL names, checked exactly as the connection rule checks it.
 *
 * It is used to prove the fixture provider's ledger is a different database, so it is never derived
 * from a name this process could not compare.
 */
function applicationDatabaseName(databaseUrl: string): string {
  const checked = checkLoopbackDatabaseUrlFor(DATABASE_VARIABLE, databaseUrl);
  if (!checked.ok) throw new TypeError(checked.issue);
  return checked.database;
}

/** A stable UUID for one guard logical request, derived from its own scope. */
function stableGuardId(seed: string, scope: string): string {
  const hex = createHash('sha256').update([seed, scope].join('\u001f')).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * The one capability the evaluator holds over the booking state: read the last snapshot.
 *
 * It is `load` and nothing else — no `save`, no connector, no reconciliation handle — so a
 * finding can be corroborated by the independent ledger without any path that could write to
 * it, charge a fee or dispatch a change. The simulator writes the file by default; with a
 * shared fixture process it is that process's file and this deployment only reads it.
 */
function bookingLedger(store: LocalBookingFixtureStore): AnalyticsFixtureLedger {
  return { load: () => store.load() };
}

function bookingSimulator(
  config: ConciergeConfig,
  log: (line: string) => void,
  store: LocalBookingFixtureStore,
  clock: { now(): string },
): BookingConnector {
  const seed = pilotBookingSeed();
  const provider: InMemoryBookingProvider = new InMemoryBookingProviderClass({
    ...seed,
    providerId: 'booking-local-pilot',
    store,
    // The simulator and the evaluator read the same injected UTC clock, so the applied time,
    // the charge and the synthetic observation deadline are decided against one "now".
    clock: () => new Date(clock.now()),
    services: (seed.services ?? []).map((service) => ({
      ...service,
      companyId: config.companyId,
      serviceId: config.booking.serviceId,
      name: config.booking.serviceName,
      timezone: config.booking.timezone,
    })),
    bookings: (seed.bookings ?? []).map((booking) => ({
      ...booking,
      companyId: config.companyId,
      bookingId: config.booking.bookingId,
      serviceId: config.booking.serviceId,
    })),
    slots: (seed.slots ?? []).map((slot) => ({
      ...slot,
      companyId: config.companyId,
      serviceId: config.booking.serviceId,
    })),
  });
  const connector = createBookingConnector(provider, { clock: () => new Date(clock.now()) });
  log(
    `concierge booking: local fixture simulator (${connector.connectorId}, environment=${provider.environment}); state ${config.files.bookingFixture}. No external booking backend is selected.`,
  );
  return connector;
}

/**
 * The one fetch the shared fixture is reached through.
 *
 * The adapter builds every request from the configured origin, and this wrapper proves it: a
 * URL that no longer starts at that origin is refused before a socket is opened, and a
 * redirect is an error rather than a second hop, so no answer and no write can arrive from
 * another host or over another scheme.
 */
function sharedFixtureFetch(origin: string): HttpFetchLike {
  return async (url, init) => {
    if (!url.startsWith(`${origin}/`)) {
      throw new Error('the booking adapter left the shared fixture origin');
    }
    return globalThis.fetch(url, { ...init, redirect: 'error' });
  };
}

/**
 * The shared booking fixture process, as this deployment's one booking backend.
 *
 * The process owns the bookings, the slots, the operation ledger, the invocation record and
 * every mutation; this side keeps no store and no snapshot path, so it has no way to write
 * any of them. It is reached through the documented HTTP adapter, and the provider the
 * connector sees is restated as `fixture` with the adapter's guarantees: these are local
 * fixture results, never sandbox evidence, whatever the adapter calls itself. The connector
 * id is the one the in-process simulator has always reported, so an operation an earlier run
 * persisted still resolves to the same backend when recovery looks it up after a restart.
 */
function sharedBookingFixtureConnector(
  fixture: SharedBookingFixtureConfig,
  log: (line: string) => void,
  clock: { now(): string },
): BookingConnector {
  const remote = createHttpBookingProvider({
    baseUrl: fixture.baseUrl,
    providerId: fixture.providerId,
    headers: () => ({ authorization: `Bearer ${fixture.token}` }),
    fetch: sharedFixtureFetch(fixture.baseUrl),
  });
  const provider: BookingProvider = {
    providerId: remote.providerId,
    environment: 'fixture',
    guarantees: remote.guarantees,
    getBooking: remote.getBooking.bind(remote),
    listAvailability: remote.listAvailability.bind(remote),
    quoteChange: remote.quoteChange.bind(remote),
    applyChange: remote.applyChange.bind(remote),
    getOperation: remote.getOperation.bind(remote),
  };
  const connector = createBookingConnector(provider, { clock: () => new Date(clock.now()) });
  log(
    `concierge booking: shared fixture process at ${fixture.baseUrl} (${connector.connectorId}, environment=${provider.environment}); the process owns the state, this deployment holds no recorder credential and no external booking backend is selected.`,
  );
  return connector;
}

export async function createConciergeComposition(
  options: ConciergeCompositionOptions = {},
): Promise<ConciergeComposition> {
  const config = options.config ?? loadConciergeConfig();
  const log = options.log ?? ((line: string) => console.log(line));
  const clock = options.clock ?? systemClock;
  const conversationsConfig = options.conversations ?? null;

  // The boot gate runs on configuration alone, before a client is created, before this
  // composition's first write (`ensureCompany`) and before any listener.
  if (conversationsConfig !== null) {
    assertConversationsFoundationIsLocal({
      config,
      conversations: conversationsConfig,
      injectedPrisma: options.prisma !== undefined,
    });
  }

  const issuanceFixtureConfig = options.conversationsIssuance ?? null;
  const acceptanceSeam = options.conversationsIssuanceAcceptanceSeam ?? null;
  if (issuanceFixtureConfig !== null) {
    if (conversationsConfig === null) {
      throw new TypeError(
        'the issuance lifecycle fixture needs the Conversations foundation: a provider cannot be composed without its issuance intents',
      );
    }
    assertIssuanceFixtureIsLocal(config, issuanceFixtureConfig);
  }

  // The proof fixture is the same provider's second seam, so it can only be opted into beside the
  // issuance fixture and only with that fixture's own ledger and handle key.
  const proofFixtureConfig = options.conversationsProof ?? null;
  const proofSeams = options.conversationsProofSeams ?? null;
  if (proofFixtureConfig !== null) {
    if (conversationsConfig === null || issuanceFixtureConfig === null) {
      throw new TypeError(
        'the proof fixture needs the Conversations foundation and its issuance fixture: one provider owns the accepted issue and the verdict of the slot reserved for it',
      );
    }
    assertProofFixtureIsLocal(config, proofFixtureConfig, issuanceFixtureConfig);
  }

  const ownsPrisma = options.prisma === undefined;
  const prisma = options.prisma ?? new PrismaClient({ datasourceUrl: config.databaseUrl });

  // A connection that does not answer is refused before the first write below, and a client this
  // composition created is closed again so a refused boot leaves nothing open behind it.
  if (conversationsConfig !== null) {
    try {
      await probeConversationDatabase(prisma);
    } catch (error) {
      if (ownsPrisma) await prisma.$disconnect().catch(() => undefined);
      throw error;
    }
  }

  // The store's clock is the composition's: the claim lease, the Analytics association time and
  // the guard decisions all read one instant, so a transaction that records all three records
  // them against the same "now".
  const store = createConciergeStore({
    prisma,
    claimLeaseMs: config.claimLeaseMs,
    clock: () => new Date(clock.now()),
  });
  await store.ensureCompany({ companyId: config.companyId, name: config.companyName });

  const policyRepository = createPolicyRepository(store);
  await ensurePilotPolicy(policyRepository, config);
  const policy = createPolicyRegistry(policyRepository);

  const verificationMetadata = new VerificationMetadataStore(config.files.verificationMetadata);
  // A delivery holds a lock while its steps commit. Keep lock waiters out of the store's pool.
  const chatLockClient = new PrismaClient({ datasourceUrl: config.databaseUrl });

  /**
   * The platform content gate for this pilot.
   *
   * The fingerprint key is derived, not literal. It is a domain-separated HMAC over the
   * fixture-only operator credential this deployment already requires — restart-stable, not
   * public, never logged, never stored beside a fingerprint, and never read from a second
   * place that could drift. A nonfixture deployment substitutes its own key material through
   * its secret store; only the key version is recorded.
   */
  const guardKey: GuardFingerprintKey = {
    keyVersion: 'fixture.derived.v1',
    secret: createHmac('sha256', config.operator.token)
      .update('teekirol/guard/fingerprint/v1')
      .digest('hex'),
  };
  // The attached read is the closest opt-in to a transport this composition has, so it is validated
  // before anything is composed with it: the key must be its own 32 bytes, independent of the guard
  // fingerprint and of every credential and subject key version this fixture holds.
  const attachedReadFixtureConfig = options.conversationsAttachedRead ?? null;
  if (attachedReadFixtureConfig !== null) {
    if (conversationsConfig === null) {
      throw new TypeError(
        'the attached-read fixture needs the Conversations foundation: an attached case cannot be read without its conversation',
      );
    }
    assertAttachedReadFixtureIsLocal({
      config,
      conversations: conversationsConfig,
      attachedRead: attachedReadFixtureConfig,
      witnessKey: guardKey,
    });
  }

  const heldReplyFixtureConfig = options.conversationsHeldReply ?? null;
  if (heldReplyFixtureConfig !== null) {
    assertHeldReplyFixtureIsLocal({
      config,
      conversations: conversationsConfig,
      attachedRead: attachedReadFixtureConfig,
      proof: proofFixtureConfig,
      heldReply: heldReplyFixtureConfig,
    });
  }

  const guardUnitOfWork = createGuardUnitOfWork(store);
  const guardService = new GuardDecisionService({
    store: guardUnitOfWork,
    clock,
    ids: { next: () => randomUUID() },
  });
  // One reader of the active revision: publication, the materialized review and the
  // verification challenge limits all agree on what is in force.
  const guardSettings = new GuardSettingsService({
    store: guardUnitOfWork,
    clock,
    decisions: guardService,
  });
  const contentGate = createWebContentGate({
    service: guardService,
    key: guardKey,
    // A stored value is re-checked under the revision in force now, not the one that let it
    // be stored. The revision is part of the review's identity, so tightening the tenant
    // rules produces a fresh decision instead of replaying the earlier allow.
    activeRevision: (companyId) => guardSettings.activeRevision(companyId),
    // The fixture verification answer is an exact in-memory detector value: it must never
    // appear in generic chat, and it is never logged, recorded, fingerprinted or sent to a model.
    configuredProofs: [config.verification.code],
  });

  /**
   * The channel claim guard for the outbound transport boundary.
   *
   * It is the same decision service and key as the content gate, so a reply published into
   * the transcript and a reply handed to `sendChatReply` are decided by one platform under
   * one active revision. The standalone send helper cannot be called without this claim.
   */
  const channelGuard = createChannelContentGuard({
    service: guardService,
    clock,
    key: guardKey,
  });

  // The durable conversation records. Intake is resolved against them, so they are loaded
  // before the repositories that read admitted content through them.
  const sessions = new DurableChatSessionStore(config.files.chatSessions);

  const repositories = createConciergeRepositories({
    store,
    chatLockClient,
    config,
    verificationMetadata,
    // The transcript is the delivery for web chat, so the publication decision and the saved
    // reply commit in one transaction.
    outbound: createTranscriptPublication({ gate: contentGate }),
    // A message that acquires its case records that attachment in the same transaction, linked
    // to the intake decision that admitted its content before the case existed.
    attachments: contentGate,
    // The public inbound writer takes its content from this checkpoint and its identifiers
    // from the conversation record, so a caller cannot persist an unadmitted turn.
    checkedInbound: contentGate,
    sessions,
  });

  // The guarded transcript publication is the composition's own writer: the prompt a challenge
  // publishes is decided and stored inside the transaction that stores its row, exactly as a reply is.
  const publication = createTranscriptPublication({ gate: contentGate });

  /**
   * The current-revision re-check of projected fields, composed once.
   *
   * The attached-case page and the held turn's model input take the same decision about the same row: the
   * content gate's `reviewMaterialized`, keyed by the company's active revision and by one stable field key
   * per field, so a re-read replays its recorded decision and a tightened revision decides it again. One
   * object is shared by both so a stored message can never be admitted for a page and withheld for a reply
   * by two different rules.
   *
   * The held turn's model input has two fields, and they are decided separately: the held message under
   * its message key, and the case's public request summary under its own case key. Neither is derived from
   * the other's verdict, so a summary a tightened revision would withhold cannot reach a model behind the
   * inbound text it was written from.
   */
  const transcriptProjection = {
    readRevision: (companyId: string) => guardSettings.activeRevision(companyId),
    async reviewMessage(review: {
      readonly companyId: string;
      readonly caseId: string;
      readonly conversationId: string;
      readonly messageId: string;
      readonly role: 'customer' | 'assistant' | 'adviser';
      readonly direction: 'inbound' | 'outbound';
      readonly text: string;
      readonly at: Date;
    }) {
      const verdict = await contentGate.reviewMaterialized({
        companyId: review.companyId,
        // The conversation is the review's own scope, so one message's decisions are
        // stable across reads and cannot collide with another conversation's.
        sessionId: `conversations:${review.conversationId}`,
        // One stable key per stored message: a re-read replays its recorded decision and a
        // tightened revision decides it again. The direction is the stored row's own.
        fieldKey: `transcript.message:${review.messageId}`,
        text: review.text,
        direction: review.direction,
        at: review.at.toISOString(),
        caseId: review.caseId,
      });
      if (verdict.kind === 'keep') return { kind: 'keep' as const, text: verdict.text };
      if (verdict.kind === 'withhold') return { kind: 'withhold' as const };
      return { kind: 'unavailable' as const };
    },
    async reviewCaseRequestSummary(review: {
      readonly companyId: string;
      readonly caseId: string;
      readonly conversationId: string;
      readonly text: string;
      readonly at: Date;
    }) {
      const verdict = await contentGate.reviewMaterialized({
        companyId: review.companyId,
        // The same conversation scope as the transcript review, so this field's decisions sit beside the
        // held message's in the same delivery scope without ever sharing a slot with them.
        sessionId: `conversations:${review.conversationId}`,
        // Its own stable key, naming the case rather than a message: one slot per case summary, replayed on
        // a re-read and decided again when the revision moves.
        fieldKey: `held.case.requestSummary:${review.caseId}`,
        text: review.text,
        // The summary is the customer's own request, materialized from what they wrote, so it is reviewed
        // in the inbound direction the held message is reviewed in. It is not outbound copy and is never
        // decided as a reply.
        direction: 'inbound',
        at: review.at.toISOString(),
        caseId: review.caseId,
      });
      if (verdict.kind === 'keep') return { kind: 'keep' as const, text: verdict.text };
      if (verdict.kind === 'withhold') return { kind: 'withhold' as const };
      return { kind: 'unavailable' as const };
    },
  };

  // The fixture provider owns its ledger, in a database of its own. It is constructed only when the
  // explicit lifecycle option named one, it connects on its first statement, and its DSN was proved to
  // be a separate loopback database before this point.
  const issuanceLedger =
    issuanceFixtureConfig === null
      ? null
      : createPostgresFixtureIssuanceLedger({
          dsn: issuanceFixtureConfig.ledgerDsn,
          applicationDatabase: applicationDatabaseName(config.databaseUrl),
        });

  // The provider's proof ledger is a second table set in the same provider database, reached through
  // its own module and its own lazily-created client: a composition that never checks a code never
  // connects, and the application's rows are never visible to it.
  const proofLedger =
    proofFixtureConfig === null || issuanceLedger === null
      ? null
      : createPostgresFixtureProofLedger({
          dsn: proofFixtureConfig.ledgerDsn,
          applicationDatabase: applicationDatabaseName(config.databaseUrl),
        });

  /**
   * The one signed client this deployment reaches the AI service with.
   *
   * It is constructed before the Conversations foundation because the held-turn reply may be drafted
   * through it: the legacy gateway and the read-only held-reply handler present the same tenant binding
   * over the same loopback origin, so there is one client, one key and one timeout.
   */
  const assistant = new AssistantClient({
    baseUrl: config.ai.baseUrl,
    token: config.ai.token,
    timeoutMs: config.ai.timeoutMs,
    // The service derives the same key from the same fixture secret, so every turn and result
    // carries a tenant binding that no body field can choose.
    signingSecret: config.ai.signingSecret,
  });
  if (config.ai.token === null) {
    log(
      `concierge ai: ${config.ai.baseUrl} is loopback and no service token is configured; the AI service must stay bound to 127.0.0.1`,
    );
  }

  /**
   * The model this composition drafts a held turn's final reply with, or nothing.
   *
   * An explicitly injected port is used exactly as it stands. When the option names the real local
   * assistant instead, the adapter is built here over the signed client above and the private company
   * scope the option carries — a scope that is never part of the view, and that the fixture gate has
   * already validated against this composition's own company.
   */
  const heldReplyModel: HeldReplyModelPort | null =
    heldReplyFixtureConfig === null
      ? null
      : heldReplyFixtureConfig.model != null
        ? heldReplyFixtureConfig.model
        : createAssistantHeldReplyModel({
            assistant,
            companyId: heldReplyFixtureConfig.assistant?.companyId,
          });

  // One durable ledger for the readers and, by default, the one the simulator writes. A shared
  // fixture process writes the snapshot instead, so the store here stays a read-only view of
  // the same file for the Coach negotiation: this deployment never saves it.
  const bookingFixture = createLocalBookingFixtureStore({ filePath: config.files.bookingFixture });
  const connector =
    config.sharedBookingFixture === null
      ? bookingSimulator(config, log, bookingFixture, clock)
      : sharedBookingFixtureConnector(config.sharedBookingFixture, log, clock);

  // The foundation's services run over the store, content gate, Guardrails key, advisory lock and
  // clock this composition already owns; nothing is forked or stubbed for it.
  let conversations: ConversationFoundation | null = null;
  if (conversationsConfig !== null) {
    conversations = createConversationFoundation({
      config,
      conversations: conversationsConfig,
      store,
      prisma,
      contentGate,
      // The intake witness uses the composition's own synthetic key and excludes the configured
      // synthetic proof the content gate excludes.
      witnessKey: guardKey,
      // The conversation's existing session lock, keyed by company and private address.
      withChatSession: repositories.messages.withChatSession,
      // The real configured directory: the one fixture booking, its owner and its contact.
      resources: repositories.resources,
      clock,
      // The lifecycle fixture, or nothing: the fixture provider port, its own ledger and the
      // composition's guarded publication, composed only when the explicit option asked for them.
      issuanceFixture:
        issuanceFixtureConfig === null || issuanceLedger === null
          ? null
          : {
              connector: createFixtureIssuanceConnector({
                ledger: issuanceLedger,
                // The dedicated configured fixture material, in its own domain: a handle is never
                // derived from the composition's Guardrails key, so a restart that only has the
                // configured fixture configuration derives the same handle.
                handleKey: issuanceFixtureConfig.handleKey,
                now: () => new Date(clock.now()),
              }),
              publication,
              // The trusted acceptance seam, when and only when a fixture acceptance run supplied it.
              ...(acceptanceSeam === null ? {} : { afterAcceptanceCommitted: acceptanceSeam }),
            },
      // The proof seam of the same provider, or nothing. The trusted answer it compares in constant
      // time is the composition's own configured fixture code, never a second configured value.
      proofFixture:
        proofFixtureConfig === null || proofLedger === null || issuanceLedger === null
          ? null
          : {
              connector: createFixtureProofConnector({
                ledger: proofLedger,
                issuance: issuanceLedger,
                handleKey: proofFixtureConfig.handleKey,
                answer: config.verification.code,
                now: () => new Date(clock.now()),
              }),
              ...(proofSeams === null ? {} : { seams: proofSeams }),
            },
      // The attached-case read, or nothing: the composition's own content gate re-checks each stored
      // message under the revision in force now, and the cursor key is the fixture's own 32 bytes.
      attachedRead:
        attachedReadFixtureConfig === null
          ? null
          : {
              cursorKey: attachedReadFixtureConfig.cursorKey,
              projection: transcriptProjection,
            },
      // The held turn's final reply, or nothing: the explicitly supplied model port drafts from one proved
      // view, the composition's own guarded writer publishes it, and the shared projection re-checks the held
      // text and the case summary separately under the revision in force. Absent, the continuation pass
      // leaves every candidate queued.
      heldReply:
        heldReplyFixtureConfig === null || heldReplyModel === null
          ? null
          : {
              model: heldReplyModel,
              publication,
              projection: transcriptProjection,
            },
      // The one read-only appointment port of both reply paths, or nothing: it reads the configured pilot
      // booking through the very connector this composition already owns — the in-process simulator for the
      // local fixture and the shared fixture process for the shared one, so both answer the same booking — and
      // it states the configured zone. It is composed only beside the explicit held-reply fixture, because
      // that is the only seam that may answer an appointment, and it has no write, quote or second method.
      bookingFacts:
        heldReplyFixtureConfig === null || heldReplyModel === null
          ? null
          : createFixtureBookingFactPort({
              connector,
              companyId: config.companyId,
              bookingId: config.booking.bookingId,
              timeZone: config.booking.timezone,
            }),
    });
    // The line reports the composition that exists on this checkpoint, not the surfaces of an earlier one:
    // each fixture surface is named only when its own explicit option composed it, the case-attached read
    // and the audited handoff request are named because this foundation mounts them, and the one public
    // surface that is still absent is the /v1/conversations API route.
    const fixtureSurfaces = [
      proofFixtureConfig === null ? null : 'the fixture proof seam',
      attachedReadFixtureConfig === null ? null : 'the attached-case projection',
      heldReplyFixtureConfig === null ? null : 'the held-turn reply',
    ].filter((surface) => surface !== null);
    log(
      [
        `concierge conversations: foundation composed for company ${conversationsConfig.companyId} (posture ${conversationsConfig.posture})`,
        issuanceFixtureConfig === null
          ? 'the maintenance cadence drains admitted turns through the first-case bind into one prepared issuance intent and contacts no provider'
          : 'the explicit fixture issuance lifecycle is composed: the maintenance cadence claims one fixture issue call under the committed issue key, activates the pending verification and publishes one fixed verification prompt through Guardrails',
        fixtureSurfaces.length === 0
          ? 'no fixture proof seam, attached-case projection or held-turn reply is composed'
          : `the fixture surfaces composed are ${fixtureSurfaces.join(', ')}`,
        attachedReadFixtureConfig === null
          ? 'no case-attached read, handoff request or external transport exists'
          : 'the case-attached read is served and the audited operator handoff request is mounted beside it, and no external transport exists',
        'the public /v1/conversations API route remains disabled on this checkpoint',
      ].join('; '),
    );
  }

  const ids: IdGenerator = {
    next(kind) {
      // Recorded ids are opaque; the kind prefix makes an audit line readable.
      void kind;
      return randomUUID();
    },
  };

  const identity = createCaseIdentityService({
    cases: repositories.cases,
    verifications: repositories.verifications,
    resources: repositories.resources,
    audit: repositories.audits,
    provider: createLocalPilotVerificationProvider({
      code: config.verification.code,
      deliveryAddress: config.verification.deliveryAddress,
      log,
    }),
    clock,
    ids,
    // The tenant's published challenge limits tighten the issued challenge and every answer
    // to it. The revision is read per operation, so a tightening published between issue and
    // use applies to the use, and the earlier of the stored and the current expiry wins.
    challengeLimits: {
      async read(companyId: string) {
        const active = await guardSettings.active(companyId);
        if (active === null) return null;
        return {
          ...(active.limits.challengeAttempts === undefined
            ? {}
            : { attempts: active.limits.challengeAttempts }),
          ...(active.limits.challengeLifetimeSeconds === undefined
            ? {}
            : { lifetimeSeconds: active.limits.challengeLifetimeSeconds }),
        };
      },
    },
    config: {
      attemptLimit: config.verification.attemptLimit,
      ttlSeconds: config.verification.ttlSeconds,
      level: config.verification.level,
      factor: config.verification.factor,
    },
  });

  const execution = createExecutionWiring({
    repositories,
    connector,
    clock,
    ids: systemIds,
    claimLeaseMs: config.claimLeaseMs,
    // The real composition always supplies the audited quote guard: a dispatch cannot claim
    // without the authoritative per-slot quote recorded for the proposal.
    effectGuard: createBookingEffectGuard({
      clock,
      tenantLimitMinor: config.policy.feeLimitMinor,
    }),
    // The provider's own answer, read before the claim transaction opens, so a moved booking, a
    // filled slot, a changed fee or a new revision blocks the write instead of applying it.
    freshness: createBookingFreshnessReader({ repositories, connector }),
  });

  // The team inquiry: one coordinator over the PostgreSQL coordination repositories, one
  // fixture directory release, one synthetic transport over the durable merchant ledger.
  // Null when no fixture merchant is configured, so an unchanged pilot starts exactly as it
  // did and needs no merchant configuration or credentials.
  const coordinationWiring = createCoordinationWiring({
    config,
    store,
    repositories,
    sessions,
    clock,
    log,
    // The one platform guard: the same decision service the chat transcript uses. Coordination
    // cannot be composed without it, so a reply, a send and a published result are decided under
    // the same active revision as every other message.
    guard: {
      service: guardService,
      configuredProofs: [config.verification.code],
    },
  });
  const coordinationService = coordinationWiring?.service ?? null;
  const coordinationOperator: CoordinationOperatorPort | null = coordinationWiring?.operator ?? null;

  const operator = createOperatorWiring({
    config,
    repositories,
    execution,
    policyRepository,
    clock,
    // Operator notes and every free-text value the console shows are decided under the
    // company's current revision through the same gate as customer content.
    textGuard: createOperatorTextGuard({ gate: contentGate }),
    ...(coordinationOperator === null ? {} : { coordination: coordinationOperator }),
  });

  const gateway = new ConciergeChatGateway({
    config,
    repositories,
    identity,
    execution,
    policy,
    connector,
    assistant,
    sessions,
    handoffs: operator.handoffIntake,
    clock,
    log,
    /**
     * Intake writes a message only from the checkpoint this resolver returns: the sanitized
     * content the intake decision recorded for exactly this conversation and delivery. The
     * caller's copy of the text is never accepted, so a direct caller cannot become a turn.
     */
    guard: contentGate,
    /**
     * A held message — legacy, or checkpointed under an earlier revision — carries no
     * authority for the turn that is about to read it. Its stored text is decided here under
     * the current company revision, with the scoped company, case and message identities and
     * the inbound direction, so inbound settings apply. A refusal or fault leaves it
     * unprocessed and the customer gets fixed copy instead.
     */
    heldInbound: {
      async reviewHeldInbound({ companyId, caseId, messageId, address, text, at }) {
        const verdict = await contentGate.reviewMaterialized({
          companyId,
          // The conversation the message belongs to, not a value the message or a caller
          // chooses. It scopes the review's identity together with the message's own id.
          sessionId: `chat:${address}`,
          // One stable field per held message: a re-check replays its recorded decision and
          // a tightened revision decides it again. The stage is `legacy_projection`, because
          // this value was already stored before it was projected to the model.
          fieldKey: `held.inbound:${messageId}`,
          text,
          direction: 'inbound',
          at,
          caseId,
        });
        if (verdict.kind === 'keep') return { kind: 'keep', text: verdict.text };
        if (verdict.kind === 'withhold') return { kind: 'withhold', detail: verdict.reason.detail };
        return { kind: 'unavailable' };
      },
    },
    /**
     * The platform booking gate. It binds the proposal to the authoritative per-slot quote
     * read from the fixture and records the ceiling decision, so dispatch can re-check the
     * same binding instead of trusting the proposal's own numbers.
     */
    proposalGuard: {
      async recordQuote({ proposal, quote, now }) {
        const evaluation = await guardService.evaluateBooking({
          proposal: {
            companyId: proposal.companyId,
            caseId: proposal.caseId,
            proposalId: proposal.proposalId,
            action: proposal.action,
            parameters: proposal.parameters,
            parametersDigest: proposal.parametersDigest,
          },
          quote,
          tenantLimitMinor: config.policy.feeLimitMinor,
          now,
          logicalRequestId: stableGuardId('booking-proposal', proposal.proposalId),
          actor: { kind: 'automation' },
          channel: 'web_chat',
          stage: 'preparation',
        });
        return {
          allowed: evaluation.result.outcome === 'allow',
          reasonCodes: evaluation.result.reasonCodes,
        };
      },
    },
  });

  // Coach analytics: nothing below exists unless the fixture option is enabled. The wiring
  // shares the simulator's ledger (read-only), hands the evaluator the coordinator's own
  // merchant-effect check, and extends the operator authenticator with the two configured
  // actor sessions. Nothing here can send, charge, approve or change a customer's case.
  const analyticsWiring = createAnalyticsWiring({
    config,
    store,
    clock,
    ledger: bookingLedger(bookingFixture),
    next: operator.authenticator,
    log,
  });

  // The panel reuses the chat gateway's own resume/authorise path, so the case, actor and
  // verification behind every customer action are the ones a chat turn would use.
  const coordinationCustomer: CoordinationCustomerPort = {
    resolve: (input) => gateway.resolveCoordinationContext(input),
  };
  const coordinationPanel: ChatCoordinationPanel | null =
    coordinationService === null
      ? null
      : {
          resolve: (input) => coordinationCustomer.resolve(input),
          view: (context) => coordinationService.view(context),
        };
  const coordinationCallback: MerchantCallbackHandler | null = coordinationWiring?.callback ?? null;

  if (coordinationService !== null) {
    // The merchant's own identity and the ledger path stay out of the log: the release version
    // and the policy version are enough to say which deployment started.
    log(
      `concierge team: ${config.team.enabled ? 'enabled' : 'disabled'} (directory ${config.team.fixture?.directoryVersion ?? 'none'}, policy ${config.team.policyVersion}, callback ${coordinationCallback === null ? 'not registered' : 'registered'}${coordinationWiring?.failpoint.point === null || coordinationWiring?.failpoint.point === undefined ? '' : `, PAUSED at ${coordinationWiring.failpoint.point} (test only)`})`,
    );
  }
  if (analyticsWiring === null) {
    log(
      'concierge analytics: off (capture is installed by the migration; the inventory, the evaluator, the reviews and the routes stay dark until CONCIERGE_ANALYTICS_ENABLED is set)',
    );
  } else {
    log(
      `concierge analytics: enabled for ${config.analytics.sessions.length} local actor session(s), evaluator ${analyticsWiring.workerId}, lease ${config.analytics.worker.leaseMs}ms; the fixture seed publishes ${FIXTURE_RUBRIC.rubricId}@${FIXTURE_RUBRIC.version}, ${FIXTURE_TAXONOMY.taxonomyId}@${FIXTURE_TAXONOMY.version} and ${FIXTURE_AGREEMENT.agreementId}@${FIXTURE_AGREEMENT.version}`,
    );
  }

  let stopped = false;

  async function runMaintenance(): Promise<MaintenanceReport> {
    const errors: string[] = [];
    let expiredVerifications = 0;
    let recoveredOperations: string[] = [];
    try {
      const expired = await identity.expireDueVerifications(config.companyId, clock.now());
      expiredVerifications = expired.expired;
    } catch (error) {
      errors.push(`verification expiry: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      const recovered = await execution.recovery.recoverDue({
        companyId: config.companyId,
        staleBefore: clock.now(),
      });
      recoveredOperations = recovered
        .filter((outcome) => outcome.kind !== 'settled')
        .map((outcome) => (outcome.kind === 'not_found' ? outcome.operationId : outcome.operation.operationId));
      for (const outcome of recovered) {
        if (outcome.kind === 'reconciled') {
          log(
            `concierge recovery: operation ${outcome.operation.operationId} reconciled to ${outcome.operation.status}`,
          );
        }
        if (outcome.kind === 'pending_review') {
          log(
            `concierge recovery: operation ${outcome.operation.operationId} needs a human (${outcome.reason})`,
          );
        }
      }
    } catch (error) {
      errors.push(`operation recovery: ${error instanceof Error ? error.message : String(error)}`);
    }

    // Reconciling a merchant effect is not an approval and not a new dispatch: it expires
    // stale approvals and resolves sends that may already have left. It runs while the
    // feature is off, as long as the fixture is configured.
    let coordination: CoordinationMaintenanceReport | null = null;
    if (coordinationService !== null) {
      try {
        coordination = await coordinationService.maintenance();
        if (coordination.reconciled > 0) {
          log(`concierge team: reconciled ${coordination.reconciled} merchant send(s) by their original key`);
        }
        if (coordination.overdueRuns > 0) {
          log(`concierge team: ${coordination.overdueRuns} inquiry(s) passed their deadline and need a person`);
        }
        if (coordination.dispatched > 0) {
          log(`concierge team: ${coordination.dispatched} due step(s) ran`);
        }
      } catch (error) {
        errors.push(`coordination: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    // The Coach pass is off unless the fixture option is enabled, and it is independent of
    // every sweep above: it reads customer records and writes analytics rows only. A failure
    // here is recorded and changes nothing a customer, an operator or the recovery sweep does.
    let analytics: AnalyticsMaintenanceReport | null = null;
    if (analyticsWiring !== null) {
      try {
        analytics = await analyticsWiring.maintenance();
        for (const error of analytics.errors) errors.push(`analytics ${error}`);
        for (const definition of analytics.definitions) {
          log(`concierge analytics: seeded ${definition}`);
        }
        if (analytics.state === 'fenced') {
          log('concierge analytics: paused for shutdown before this pass claimed anything');
        } else {
          if (analytics.backfill !== null && analytics.counts !== null) {
            log(
              `concierge analytics: inventory ${analytics.backfill.state} (${analytics.backfill.casesScanned} cases, ${analytics.backfill.provisionalScanned} provisional), ${analytics.counts.caseSubjects} case ticket(s), ${analytics.counts.provisionalSubjects} provisional, ${analytics.counts.pendingWork} pending, ${analytics.counts.unconsumedChanges} change(s) queued`,
            );
          }
          if (analytics.passes.length > 0) {
            const outcomes = analytics.passes.map((pass) => `${pass.component}:${pass.outcome}`).join(', ');
            log(
              `concierge analytics: worker ${outcomes}; leases retrying ${analytics.leases.retrying} exhausted ${analytics.leases.exhausted}, deadlines requeued ${analytics.deadlines.requeued}`,
            );
          }
        }
      } catch (error) {
        errors.push(`analytics: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // The physical retention pass runs only when the programmatic fixture option composed the
    // foundation, and it runs first: an admission whose 24-hour recovery window has ended and a
    // conversation past its 30-day retirement are retired before any pass below can read them as
    // work. Each candidate is acted on under its own conversation's session lock, so it serializes
    // with the send, the retry and every other pass without ever holding a transaction open. It
    // contacts no provider, grants nothing and reports counts only.
    let conversationsRetention: ConversationRetentionSummary | null = null;
    if (conversations !== null) {
      try {
        conversationsRetention = await conversations.retention.tick();
        if (conversationsRetention !== null) {
          const retained = conversationsRetention;
          if (
            retained.scannedReplay > 0 ||
            retained.scannedRetirements > 0 ||
            retained.scannedHandles > 0
          ) {
            log(
              `concierge conversations: retention scanned ${retained.scannedReplay} expired admission(s) and ${retained.scannedRetirements} due conversation(s), spent ${retained.spent}, released ${retained.released}, withheld ${retained.withheld}, deferred ${retained.deferred}, replayed ${retained.replayed}, paused ${retained.paused}, retired ${retained.retired}, retirements replayed ${retained.retirementsReplayed}, retirements paused ${retained.retirementsPaused}, payloads scanned ${retained.scannedHandles}, disposed ${retained.handlesDisposed}, retained ${retained.handlesRetained}, payloads replayed ${retained.handlesReplayed}, payloads paused ${retained.handlesPaused}`,
            );
          }
        }
      } catch {
        // A fixed sentence, never the exception: a maintenance line is printed, and a driver or a
        // persistence error can carry a statement, an identifier or a value this line must not.
        errors.push('conversations: the retention pass did not complete');
      }
    }

    // The Conversations pass runs only when the programmatic fixture option composed the foundation
    // and only inside this cadence: it drains admitted turns through the first-case bind into one
    // prepared issuance intent each, and answers a subsequent message of an already-proved case as an
    // ordinary verified turn — one guarded reply, or the guard's own durable omission, with its slot
    // released. It contacts no provider, and a failure here changes nothing the sweeps above did.
    let conversationsWork: ConversationWorkSummary | null = null;
    if (conversations !== null) {
      try {
        conversationsWork = await conversations.work.tick();
        if (conversationsWork !== null && conversationsWork.scanned > 0) {
          log(
            `concierge conversations: scanned ${conversationsWork.scanned} turn(s), prepared ${conversationsWork.prepared}, already prepared ${conversationsWork.replayed}, answered ${conversationsWork.replied}, withheld ${conversationsWork.withheld}, paused ${conversationsWork.paused}, moved ${conversationsWork.stale}, failed ${conversationsWork.failed}`,
          );
        }
      } catch {
        // A fixed sentence, never the exception: a maintenance line is printed, and a driver or a
        // persistence error can carry a statement, an identifier or a value this line must not.
        errors.push('conversations: the local work pass did not complete');
      }
    }
    // The completion repair runs after the preparation pass and before the issuance stage and the
    // continuation pass, and only when the explicit proof fixture composed it. It is the bounded
    // historical write of a settlement whose completer died: the link, the deterministic event, the
    // completion move and — for a window that has closed — its retired continuation. Running it first
    // means the issuance stage no longer pauses on work this composition still owed itself.
    let conversationsProofRepair: ConversationCompletionRepairSummary | null = null;
    if (conversations !== null && conversations.proof !== null) {
      try {
        conversationsProofRepair = await conversations.proof.repair();
        if (conversationsProofRepair.scanned > 0) {
          log(
            `concierge conversations: proof repair scanned ${conversationsProofRepair.scanned}, repaired ${conversationsProofRepair.repaired}, retired ${conversationsProofRepair.retired}, replayed ${conversationsProofRepair.replayed}, paused ${conversationsProofRepair.paused}`,
          );
        }
      } catch {
        // A fixed sentence, never the exception: a maintenance line is printed, and a driver or a
        // persistence error can carry a statement, an identifier or a value this line must not.
        errors.push('conversations: the proof repair pass did not complete');
      }
    }
    // The caller-free deadline pass runs after the repair and before the issuance stage and the
    // continuation pass, and only when the explicit proof fixture composed it. It retires a counted
    // slot that reached its own deadline with the typed settlement and audited withholding the exact
    // retry would have written, so the issuance stage below reads a challenge whose proof work is
    // finished instead of deferring on a slot no caller was going to settle. It contacts no provider
    // and grants nothing.
    let conversationsProofExpiry: ConversationProofExpirySummary | null = null;
    if (conversations !== null && conversations.proof !== null) {
      try {
        conversationsProofExpiry = await conversations.proof.expire();
        if (conversationsProofExpiry.scanned > 0) {
          log(
            `concierge conversations: proof deadline scanned ${conversationsProofExpiry.scanned}, expired ${conversationsProofExpiry.expired}, retired ${conversationsProofExpiry.retired}, replayed ${conversationsProofExpiry.replayed}, paused ${conversationsProofExpiry.paused}`,
          );
        }
      } catch {
        // A fixed sentence, never the exception: a maintenance line is printed, and a driver or a
        // persistence error can carry a statement, an identifier or a value this line must not.
        errors.push('conversations: the proof deadline pass did not complete');
      }
    }
    // The fixture-only issuance lifecycle runs after the preparation pass, only when its own explicit
    // option composed it, and only inside this cadence: it claims the one issue call, activates the
    // challenge and publishes its single prompt. A failure here changes nothing the passes above did.
    let conversationsIssuance: IssuanceLifecycleSummary | null = null;
    if (conversations !== null && conversations.lifecycle !== null) {
      try {
        conversationsIssuance = await conversations.lifecycle.tick();
        if (conversationsIssuance !== null && conversationsIssuance.scanned > 0) {
          log(
            `concierge conversations: issuance scanned ${conversationsIssuance.scanned}, activated ${conversationsIssuance.activated}, prompted ${conversationsIssuance.prompted}, awaiting acceptance ${conversationsIssuance.awaitingAcceptance}, withheld ${conversationsIssuance.withheld}, paused ${conversationsIssuance.paused}, retried ${conversationsIssuance.retried}`,
          );
        }
      } catch {
        // A fixed sentence, never the exception: a maintenance line is printed, and a driver or a
        // persistence error can carry a statement, an identifier or a value this line must not.
        errors.push('conversations: the issuance lifecycle pass did not complete');
      }
    }
    // The proof continuation pass runs last and only when its own explicit option composed it. It
    // decides each queued continuation on its own rows under the conversation's session lock: with no
    // held-reply fixture it authorizes the candidate and leaves it queued, and with one it drafts the
    // held turn's reply with the local model and publishes it through the guard — stamped, finished and
    // released in one transaction — or withholds the turn terminally when the reply may not be published.
    // The one other write this pass can reach is the customer's own request for an adviser: a
    // `request_handoff` draft is queued by the ordinary handoff intake inside that same fenced
    // transaction and answered with the app's fixed copy. No booking, proposal or placeholder outcome is
    // reached either way.
    let conversationsProof: ConversationContinuationSummary | null = null;
    if (conversations !== null && conversations.proof !== null) {
      try {
        conversationsProof = await conversations.proof.tick();
        if (conversationsProof !== null && conversationsProof.scanned > 0) {
          log(
            `concierge conversations: proof continuation scanned ${conversationsProof.scanned}, replied ${conversationsProof.replied}, withheld ${conversationsProof.withheld}, paused ${conversationsProof.paused}, gone ${conversationsProof.absent}`,
          );
        }
      } catch {
        // A fixed sentence, never the exception: a maintenance line is printed, and a driver or a
        // persistence error can carry a statement, an identifier or a value this line must not.
        errors.push('conversations: the proof continuation pass did not complete');
      }
    }
    return {
      expiredVerifications,
      recoveredOperations,
      coordination,
      analytics,
      conversationsRetention,
      conversations: conversationsWork,
      conversationsIssuance,
      conversationsProofRepair,
      conversationsProofExpiry,
      conversationsProof,
      errors,
    };
  }

  const chat = {
    replies: {
      // The case transcript is the reply ledger: the gateway records the outbound message
      // before the transport runs, so a retry after a restart cannot post it twice.
      async hasSent(companyId: string, messageId: string): Promise<boolean> {
        const row = await prisma.caseMessage.findFirst({
          where: { companyId, messageId, direction: 'outbound' },
          select: { messageId: true },
        });
        return row !== null;
      },
      async recordSent(): Promise<void> {
        // Nothing extra to write: the outbound message row is the record.
      },
    },
    transport: {
      transportId: 'web-chat-transcript',
      async send(message: import('@teekirol/shared-types').OutboundMessage) {
        return {
          kind: 'sent' as const,
          providerMessageId: message.messageId,
          sentAt: clock.now(),
        };
      },
    },
  };

  // Settings administration and the decision read are mounted by the Nest module with the
  // existing operator session resolver, so the routes only exist in a composition that also
  // authenticated operators.
  const guardrails = {
    settings: guardSettings,
    reads: new GuardDecisionReadService(guardService),
    dispatches: new GuardDispatchReviewService(guardService),
  };

  return {
    config,
    store,
    repositories,
    execution,
    operator,
    gateway,
    sessions,
    booking: connector,
    policyRepository,
    chat,
    coordination:
      coordinationService === null || coordinationPanel === null || coordinationOperator === null
        ? null
        : {
            service: coordinationService,
            panel: coordinationPanel,
            customer: coordinationCustomer,
            operator: coordinationOperator,
            callback: coordinationCallback,
          },
    analytics:
      analyticsWiring === null
        ? null
        : {
            port: analyticsWiring.port,
            authenticator: analyticsWiring.authenticator,
            workerId: analyticsWiring.workerId,
          },
    clock,
    contentGate,
    channelGuard,
    guardrails,
    conversations,
    runMaintenance,
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      // Fence the evaluator before any pool closes: no claim starts after this, and a pass
      // already running is awaited, so a publication is never cut in half by process exit.
      if (analyticsWiring !== null) await analyticsWiring.stop();
      // A local Conversations pass that is already draining is fenced and awaited before any pool
      // closes: a case and its prepared intent are never cut in half by process exit.
      if (conversations !== null) {
        // The retention pass is fenced and awaited first: a disposal or a retirement it has already
        // begun is never cut in half by process exit, and nothing it would start starts after this.
        await conversations.retention.stop();
        await conversations.work.stop();
        // The lifecycle is fenced and awaited in the same way, and the fixture provider's own ledger
        // connection is closed only after its last pass has finished.
        if (conversations.lifecycle !== null) await conversations.lifecycle.stop();
      }
      if (issuanceLedger !== null) await issuanceLedger.close().catch(() => undefined);
      await Promise.all([store.disconnect(), chatLockClient.$disconnect()]);
    },
  };
}
