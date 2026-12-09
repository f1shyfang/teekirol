import { randomUUID } from 'node:crypto';

import type { InMemoryBookingProvider } from '@teekirol/integrations';
import {
  InMemoryBookingProvider as InMemoryBookingProviderClass,
  createBookingConnector,
  pilotBookingSeed,
  type BookingConnector,
} from '@teekirol/integrations';
import { PrismaClient, createConciergeStore, type ConciergeStore } from '@teekirol/db';

import { createCaseIdentityService } from '../cases/identity-service.js';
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
import { loadConciergeConfig, type ConciergeConfig } from './config.js';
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
import { createLocalPilotVerificationProvider, VerificationMetadataStore } from './verification.js';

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
 *        → AI service (F) over loopback with a service token
 *        → PolicyRegistry (D) → PostgreSQL
 *        → ExecutionService/RecoveryService (E) → PostgreSQL + connector
 *   operator console → OperatorHandoffsModule (I) → the same PostgreSQL records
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
  /** One pass of the expiry and recovery sweeps; also run at startup. */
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
}

/**
 * The one capability the evaluator holds over the booking simulator: read the last snapshot.
 *
 * It is `load` and nothing else — no `save`, no connector, no reconciliation handle — so a
 * finding can be corroborated by the independent ledger without any path that could write to
 * it, charge a fee or dispatch a change.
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

export async function createConciergeComposition(
  options: ConciergeCompositionOptions = {},
): Promise<ConciergeComposition> {
  const config = options.config ?? loadConciergeConfig();
  const log = options.log ?? ((line: string) => console.log(line));
  const clock = options.clock ?? systemClock;
  const prisma = options.prisma ?? new PrismaClient({ datasourceUrl: config.databaseUrl });

  const store = createConciergeStore({
    prisma, claimLeaseMs: config.claimLeaseMs, clock: () => new Date(clock.now()),
  });
  await store.ensureCompany({ companyId: config.companyId, name: config.companyName });

  const policyRepository = createPolicyRepository(store);
  await ensurePilotPolicy(policyRepository, config);
  const policy = createPolicyRegistry(policyRepository);

  const verificationMetadata = new VerificationMetadataStore(config.files.verificationMetadata);
  // A delivery holds a lock while its steps commit. Keep lock waiters out of the store's pool.
  const chatLockClient = new PrismaClient({ datasourceUrl: config.databaseUrl });
  const repositories = createConciergeRepositories({ store, chatLockClient, config, verificationMetadata });

  // One durable ledger for both readers: the simulator writes it, and the evaluator holds
  // only `load` over the same file.
  const bookingFixture = createLocalBookingFixtureStore({ filePath: config.files.bookingFixture });
  const connector = bookingSimulator(config, log, bookingFixture, clock);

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
  });

  const sessions = new DurableChatSessionStore(config.files.chatSessions);

  const assistant = new AssistantClient({
    baseUrl: config.ai.baseUrl,
    token: config.ai.token,
    timeoutMs: config.ai.timeoutMs,
  });
  if (config.ai.token === null) {
    log(
      `concierge ai: ${config.ai.baseUrl} is loopback and no service token is configured; the AI service must stay bound to 127.0.0.1`,
    );
  }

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
  });
  const coordinationService = coordinationWiring?.service ?? null;
  const coordinationOperator: CoordinationOperatorPort | null = coordinationWiring?.operator ?? null;

  const operator = createOperatorWiring({
    config,
    repositories,
    execution,
    policyRepository,
    clock,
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
    log(
      `concierge team: ${config.team.enabled ? 'enabled' : 'disabled'} (fixture merchant ${config.team.fixture?.merchantDisplayName ?? 'none'}, policy ${config.team.policyVersion}, ledger ${config.team.ledgerDir}, callback ${coordinationCallback === null ? 'not registered' : 'registered'}${coordinationWiring?.failpoint.point === null || coordinationWiring?.failpoint.point === undefined ? '' : `, PAUSED at ${coordinationWiring.failpoint.point} (test only)`})`,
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
    return { expiredVerifications, recoveredOperations, coordination, analytics, errors };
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
    runMaintenance,
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      // Fence the evaluator before any pool closes: no claim starts after this, and a pass
      // already running is awaited, so a publication is never cut in half by process exit.
      if (analyticsWiring !== null) await analyticsWiring.stop();
      await Promise.all([store.disconnect(), chatLockClient.$disconnect()]);
    },
  };
}
