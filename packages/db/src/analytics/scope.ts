/**
 * The analytics repositories, grouped under one namespace on the store scope.
 *
 * The capture surface is the shared `AnalyticsCaptureScope`, so the dispatch transaction
 * writes its binding through the contracts rather than this module's implementation. The
 * rest (journal, inventory, queries, definitions, retention) is bound to the same company
 * transaction as every other write in the scope.
 */
import type {
  AnalyticsCaptureScope,
  AnalyticsLifecycleEvent,
  InboundMessage,
  ObservedOperation,
  OutboundMessage,
  OutboundProducer,
  ResolutionHold,
} from '@teekirol/shared-types';

import type { RepositoryContext } from '../context.js';
import {
  appendLifecycleEvent,
  captureInboundTurn,
  captureOutboundReply,
  disposeHold,
  findConfirmationBindingForProposal,
  findDispatchAuthorizationForClaim,
  findDispatchAuthorizationForOperation,
  findReplyBasis,
  findTurnProvenance,
  listLifecycleEvents,
  listOpenHolds,
  observeAttachment,
  observeInboundOnCase,
  recordConfirmationBinding,
  recordDispatchAuthorization,
  recordReplyBasis,
  recordTurnProvenance,
  retractCurrentUnit,
  type HoldDispositionResult,
  type ObservationInput,
  type ObservationOutcome,
} from './capture.js';
import { createChangeJournal, type AnalyticsChangeJournal } from './changes.js';
import { createDefinitions, type AnalyticsDefinitions } from './definitions.js';
import { createInventory, type AnalyticsInventory } from './inventory.js';
import { createQueries, type AnalyticsQueries } from './queries.js';
import { createRetention, type AnalyticsRetentionStore } from './retention.js';

export interface HoldDispositionInput {
  readonly holdId: string;
  /** The open revision and evidence generation the reviewer read. */
  readonly expectedRevision: number;
  readonly expectedEvidenceGeneration: number;
  readonly kind:
    | 'clear_harmless'
    | 'clear_corroborated'
    | 'exclude_transfer_request'
    | 'exclude_wrong_effect'
    | 'remain_disputed';
  readonly reviewerActorId: string;
  readonly reason: string;
  readonly evidence: readonly { readonly source: string; readonly sourceId: string; readonly caseId: string }[];
  readonly requestKey: string;
  readonly requestDigest: string;
  readonly decidedAt: string;
}

export interface AnalyticsHoldRepository {
  /** Called by the inbound write path in the transaction that associates the turn. */
  observe(input: ObservationInput): Promise<ObservationOutcome>;
  /** Called when an unlinked message is claimed by its case. */
  observeAttachment(input: { readonly caseId: string; readonly messageId: string }): Promise<ObservationOutcome>;
  listOpen(caseId: string): Promise<ResolutionHold[]>;
  dispose(input: HoldDispositionInput): Promise<HoldDispositionResult>;
}

export interface AnalyticsLifecycleRepository {
  append(input: AnalyticsLifecycleEvent): Promise<AnalyticsLifecycleEvent>;
  list(caseId: string, limit?: number): Promise<AnalyticsLifecycleEvent[]>;
}

export interface AnalyticsRepositories extends AnalyticsCaptureScope {
  readonly changes: AnalyticsChangeJournal;
  readonly inventory: AnalyticsInventory;
  readonly queries: AnalyticsQueries;
  readonly definitions: AnalyticsDefinitions;
  readonly retention: AnalyticsRetentionStore;
  readonly holds: AnalyticsHoldRepository;
  readonly lifecycle: AnalyticsLifecycleRepository;
  /** Inbound capture helpers, called by the message write path only. */
  readonly inbound: {
    captureTurn(input: InboundMessage): Promise<void>;
    captureReply(input: OutboundMessage, producer?: OutboundProducer): Promise<void>;
  };
  /** Withdraw a current unit for a fresh post-resolution turn or expired evidence. */
  retractUnit(input: {
    readonly caseId: string;
    readonly reference: string;
    readonly at: string;
    readonly reasonCode: string;
    readonly generation: number;
  }): Promise<boolean>;
}

export function createAnalyticsRepositories(context: RepositoryContext): AnalyticsRepositories {
  const companyId = context.companyId;

  return {
    turnProvenance: {
      record: (input) => recordTurnProvenance(context, input),
      findForMessage: (callCompanyId, messageId) => findTurnProvenance(context, callCompanyId, messageId),
    },
    replyBasis: {
      record: (input) => recordReplyBasis(context, input),
      findForReply: (callCompanyId, replyMessageId) => findReplyBasis(context, callCompanyId, replyMessageId),
    },
    confirmationBindings: {
      record: (input) => recordConfirmationBinding(context, input),
      find: (input) =>
        findConfirmationBindingForProposal(context, input.companyId, input.proposalId, input.parametersDigest),
    },
    dispatchAuthorizations: {
      record: (input) => recordDispatchAuthorization(context, input),
      findForOperation: (callCompanyId, operationId) =>
        findDispatchAuthorizationForOperation(context, callCompanyId, operationId),
      findForClaim: (callCompanyId, claimToken) =>
        findDispatchAuthorizationForClaim(context, callCompanyId, claimToken),
    },
    changes: createChangeJournal(context),
    inventory: createInventory(context),
    queries: createQueries(context),
    definitions: createDefinitions(context),
    retention: createRetention(context),

    holds: {
      observe: (input) => observeInboundOnCase(context, input),
      observeAttachment: (input) => observeAttachment(context, input),
      listOpen: (caseId) => listOpenHolds(context, caseId),
      dispose: (input) => disposeHold({ context, ...input }),
    },

    lifecycle: {
      append: (input) => appendLifecycleEvent(context, input),
      list: (caseId, limit) => listLifecycleEvents(context, caseId, limit),
    },

    inbound: {
      captureTurn: (input) => captureInboundTurn(context, input),
      captureReply: (input) => captureOutboundReply(context, input),
    },

    retractUnit: (input) =>
      retractCurrentUnit(context, {
        caseId: input.caseId,
        reference: input.reference,
        at: new Date(input.at),
        reasonCode: input.reasonCode,
        supersedingGeneration: input.generation,
      }),
  };
}
