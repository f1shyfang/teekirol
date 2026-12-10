import { randomUUID } from 'node:crypto';

import type { ChatSession, ChatSessionStore } from '@teekirol/integrations';
import {
  createFixtureDirectoryPort,
  createLocalOutreachLedger,
  createSyntheticOutreachTransport,
} from '@teekirol/integrations/outreach';
import type { ConciergeStore } from '@teekirol/db';
import {
  outreachDirectorySchema,
  type CoordinationScope,
  type CoordinationStore,
  type OutreachDirectoryPort,
  type OutreachTransportPort,
} from '@teekirol/shared-types';
import {
  CoordinationCoordinator,
  OUTREACH_STEP_KEYS,
  createFixtureEvidenceSpecialist,
  createFixtureOutreachSpecialist,
  type OutreachPolicyPort,
} from '@teekirol/workflow-engine/coordination';

import type { GuardDecisionService } from '@teekirol/guardrails';

import type { ConciergeRepositories } from '../concierge/repositories.js';
import type { ConciergeConfig } from '../concierge/config.js';
import type { CoordinationOperatorPort } from '../handoffs/domain/ports.js';
import { createOutreachAuthority } from './authority.js';
import { createMerchantCallbackHandler, type MerchantCallbackHandler } from './callback-handler.js';
import { createCoordinationContentGuard } from './content-guard.js';
import { createFailpointGate, type FailpointGate } from './failpoint.js';
import { CoordinationService } from './service.js';

/**
 * The coordination wiring: one place that chooses an implementation.
 *
 * Everything durable is owned elsewhere and only adapted here:
 *
 * - the run, task, consent, delivery, inbox, evidence, publication and audit rows come from
 *   `createConciergeStore`, so the feature queue is PostgreSQL from the customer's normal
 *   entry point — there is no in-memory store and no second engine to fall back to;
 * - the fixed plan, the gate, the specialists, the send boundary, intake and the sweep come
 *   from `@teekirol/workflow-engine/coordination`;
 * - the merchant directory, the synthetic transport and its durable ledger come from
 *   `@teekirol/integrations/outreach`, and the ledger is the independent outcome oracle.
 *
 * What this file adds is configuration: the fixture directory release, the outreach policy
 * release, the authority re-read, the pause points and the callback proofs.
 */
export interface CoordinationWiring {
  readonly service: CoordinationService;
  readonly coordinator: CoordinationCoordinator;
  readonly operator: CoordinationOperatorPort;
  /** Present only when both callback proofs are configured. */
  readonly callback: MerchantCallbackHandler | null;
  readonly failpoint: FailpointGate;
  readonly stepKeys: typeof OUTREACH_STEP_KEYS;
}

export interface CoordinationWiringOptions {
  readonly config: ConciergeConfig;
  readonly store: ConciergeStore;
  readonly repositories: ConciergeRepositories;
  readonly sessions: ChatSessionStore & { forCase(caseId: string): Promise<readonly ChatSession[]> };
  readonly clock: { now(): string };
  readonly log: (line: string) => void;
  /**
   * The platform content guard the coordination boundaries call.
   *
   * It is the same decision service the chat transcript uses, so a reply, a send and a result
   * are decided by one platform under one active revision. There is no optional form: a
   * deployment that cannot decide content must not compose coordination at all.
   */
  readonly guard: {
    readonly service: GuardDecisionService;
    readonly configuredProofs: readonly string[];
  };
}

/** The store adapter: the coordinator sees the shared transaction scope, nothing more. */
function coordinationStoreOf(store: ConciergeStore): CoordinationStore {
  return {
    transaction<T>(companyId: string, work: (scope: CoordinationScope) => Promise<T>): Promise<T> {
      return store.transaction(companyId, (scope) => work(scope));
    },
  };
}

/**
 * The fixture merchant directory for this deployment.
 *
 * One versioned release, built from the configured fixture references, so the tenant and the
 * recipient are fixed configuration rather than a value a request can choose. A consent
 * names the release version, so replacing it re-gates the send instead of redirecting an
 * approval.
 */
function directoryOf(config: ConciergeConfig): OutreachDirectoryPort {
  const fixture = config.team.fixture;
  if (fixture === null) throw new TypeError('coordination: no fixture merchant is configured');
  return createFixtureDirectoryPort({
    directory: outreachDirectorySchema.parse({
      contractVersion: '1.0',
      directoryId: fixture.directoryId,
      version: fixture.directoryVersion,
      channel: 'email',
      entries: [
        {
          directoryId: fixture.directoryId,
          directoryVersion: fixture.directoryVersion,
          merchantRef: fixture.merchantRef,
          displayName: fixture.merchantDisplayName,
          channel: 'email',
          destinationRef: fixture.destinationRef,
          merchantPrincipalRef: fixture.merchantPrincipalRef,
          verification: 'sandbox_verified',
        },
      ],
    }),
  });
}

/**
 * The outreach policy.
 *
 * It is deterministic and static: the fixture release either permits one merchant question
 * or it does not, and it is versioned separately from the booking policy so a change to one
 * cannot silently re-authorise the other. The coordinator re-reads it immediately before
 * every send and compares it with the version the customer's consent froze, so turning the
 * feature off blocks new sends even for an existing grant.
 */
function policyOf(config: ConciergeConfig): OutreachPolicyPort {
  const policyVersion = config.team.policyVersion;
  return {
    async current() {
      const enabled = config.team.enabled;
      return {
        policyVersion,
        outcome: 'allow' as const,
        reason: enabled
          ? 'the fixture outreach policy allows one question to one directory merchant'
          : 'the fixture outreach policy is disabled',
        enabled,
      };
    },
  };
}

/**
 * The transport, with the two test-only pause points in front of it.
 *
 * `after_intent_before_send` sits before the effect (the intent is already committed);
 * `after_send_before_ack` sits after the effect and before the receipt is returned, so a
 * crash there leaves a send the coordinator must reconcile by its original key. With no
 * failpoint configured both calls return immediately.
 */
function transportOf(config: ConciergeConfig, failpoint: FailpointGate, clock: { now(): string }): OutreachTransportPort {
  const ledger = createLocalOutreachLedger({ directory: config.team.ledgerDir });
  const inner = createSyntheticOutreachTransport({
    store: ledger,
    clock: () => new Date(clock.now()),
  });

  return {
    transportId: inner.transportId,
    guarantees: inner.guarantees,
    async send(request) {
      await failpoint.reached('after_intent_before_send');
      const receipt = await inner.send(request);
      if (receipt.kind === 'accepted') await failpoint.reached('after_send_before_ack');
      return receipt;
    },
    lookup: (input) => inner.lookup(input),
  };
}

/** Everything the customer and operator surface needs, or null when no merchant is configured. */
export function createCoordinationWiring(options: CoordinationWiringOptions): CoordinationWiring | null {
  const { config, clock, log } = options;
  const fixture = config.team.fixture;
  if (fixture === null) return null;

  const failpoint = createFailpointGate({ config: config.team.failpoint, now: clock.now, log });
  const store = coordinationStoreOf(options.store);
  const directory = directoryOf(config);

  // One guard, two boundaries: the coordinator decides what becomes durable and the panel
  // decides what an already stored result may show. Sharing the instance keeps both under the
  // same decision service and configured proofs, so there is no second content path.
  const contentGuard = createCoordinationContentGuard({
    service: options.guard.service,
    configuredProofs: options.guard.configuredProofs,
  });

  const coordinator = new CoordinationCoordinator({
    store,
    clock,
    ids: { uuid: () => randomUUID() },
    directory,
    policy: policyOf(config),
    authority: createOutreachAuthority({
      companyId: config.companyId,
      cases: { readCase: (companyId, caseId) => options.repositories.readCase(companyId, caseId) },
      verifications: {
        find: (companyId, verificationId) => options.repositories.findVerification(companyId, verificationId),
      },
      sessions: options.sessions,
    }),
    transport: transportOf(config, failpoint, clock),
    outreach: createFixtureOutreachSpecialist(),
    evidence: createFixtureEvidenceSpecialist(),
    // The mailbox a send leaves from. Fixed configuration, never a request value.
    providerAccountRef: fixture.accountRef,
    directoryId: fixture.directoryId,
    replyHandleKey: config.team.replyHandleKey,
    // One lease for this process: the same value the booking dispatch uses.
    leaseMs: config.claimLeaseMs,
    contentGuard,
    consentTtlMs: fixture.consentTtlSeconds * 1000,
  });

  const service = new CoordinationService({
    config,
    coordinator,
    store,
    contentGuard,
    directory,
    cases: { readCase: (companyId, caseId) => options.repositories.readCase(companyId, caseId) },
    // The transcript writer is guarded in its own right and answers null when it refuses the
    // line, so the service sees the refusal instead of an assumed success.
    publishMessage: (message) => options.repositories.messages.recordOutbound(message),
    clock,
    log,
  });

  const callback =
    fixture.relaySecret === '' || fixture.merchantSecret === ''
      ? null
      : createMerchantCallbackHandler({
          config: {
            accountRef: fixture.accountRef,
            relaySecret: fixture.relaySecret,
            merchantPrincipalRef: fixture.merchantPrincipalRef,
            merchantSecret: fixture.merchantSecret,
            maxBytes: fixture.callbackMaxBytes,
            toleranceSeconds: fixture.callbackToleranceSeconds,
          },
          companyId: config.companyId,
          ingest: (input, content) => coordinator.ingestReply(input, content),
          afterReply: (evidenceId) => service.afterReply(evidenceId),
          failpoint,
          now: clock.now,
          log,
        });

  return {
    service,
    coordinator,
    operator: {
      view: (caseId) => service.operatorView(caseId),
      cancel: (input) => service.operatorCancel(input),
      reconcile: (input) => service.operatorReconcile(input),
      resume: (input) => service.operatorResume(input),
      releaseBlocker: (caseId) => service.releaseBlocker(caseId),
    },
    callback,
    failpoint,
    stepKeys: OUTREACH_STEP_KEYS,
  };
}
