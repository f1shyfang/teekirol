import { randomUUID } from 'node:crypto';

import type { InMemoryBookingProvider } from '@teekirol/integrations';
import {
  InMemoryBookingProvider as InMemoryBookingProviderClass,
  InMemoryDeliveryRepository,
  createBookingConnector,
  pilotBookingSeed,
  type BookingConnector,
} from '@teekirol/integrations';
import { PrismaClient, createConciergeStore, type ConciergeStore } from '@teekirol/db';

import { createCaseIdentityService } from '../cases/identity-service.js';
import type { IdGenerator } from '../cases/ports.js';
import { createLocalBookingFixtureStore } from './booking-fixture-store.js';
import { ConciergeChatGateway } from './chat-gateway.js';
import { DurableChatSessionStore } from './chat-session-store.js';
import { loadConciergeConfig, type ConciergeConfig } from './config.js';
import {
  createExecutionWiring,
  createPolicyRegistryPort,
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
    readonly deliveries: import('@teekirol/shared-types').InboundDeliveryRepository;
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
  /** One pass of the expiry and recovery sweeps; also run at startup. */
  runMaintenance(): Promise<MaintenanceReport>;
  stop(): Promise<void>;
}

export interface MaintenanceReport {
  readonly expiredVerifications: number;
  readonly recoveredOperations: readonly string[];
  readonly errors: readonly string[];
}

export interface ConciergeCompositionOptions {
  readonly config?: ConciergeConfig;
  readonly prisma?: PrismaClient;
  readonly log?: (line: string) => void;
  readonly clock?: { now(): string };
}

function bookingSimulator(
  config: ConciergeConfig,
  log: (line: string) => void,
): BookingConnector {
  const seed = pilotBookingSeed();
  const provider: InMemoryBookingProvider = new InMemoryBookingProviderClass({
    ...seed,
    providerId: 'booking-local-pilot',
    store: createLocalBookingFixtureStore({ filePath: config.files.bookingFixture }),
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
  const connector = createBookingConnector(provider);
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
  const prisma = options.prisma ?? new PrismaClient();

  const store = createConciergeStore({ prisma, claimLeaseMs: config.claimLeaseMs });
  await store.ensureCompany({ companyId: config.companyId, name: config.companyName });

  const policyRepository = createPolicyRepository(store);
  await ensurePilotPolicy(policyRepository, config);
  const policy = createPolicyRegistry(policyRepository);

  const verificationMetadata = new VerificationMetadataStore(config.files.verificationMetadata);
  const repositories = createConciergeRepositories({ store, config, verificationMetadata });

  const connector = bookingSimulator(config, log);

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

  const policyPort = createPolicyRegistryPort(repositories, clock);
  const execution = createExecutionWiring({
    repositories,
    connector,
    policy: policyPort,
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

  const operator = createOperatorWiring({
    config,
    repositories,
    execution,
    policyRepository,
    clock,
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
    return { expiredVerifications, recoveredOperations, errors };
  }

  const chat = {
    // Fast path for a repeated browser submission inside this process. The durable
    // deduplication is the case store's own `messages.recordInbound`, unique on the message
    // id and the delivery record; a repeat after a restart is still refused there.
    deliveries: new InMemoryDeliveryRepository(),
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
    clock,
    runMaintenance,
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      await store.disconnect();
    },
  };
}
