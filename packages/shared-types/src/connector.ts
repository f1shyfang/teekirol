import { z } from 'zod';

import type { ActionKind, Channel, Workflow } from './primitives.js';
import {
  actionKindSchema,
  digestSchema,
  explanationSchema,
  operationKeySchema,
  parametersSchema,
  shortTextSchema,
  timestampSchema,
  uuidSchema,
} from './primitives.js';
import { operationStatusSchema, type OperationStatus } from './operation.js';
import { contractVersionSchema } from './version.js';

export const connectorOperationSchema = z.enum(['read', 'execute', 'lookup']);

export type ConnectorOperation = z.infer<typeof connectorOperationSchema>;

export const connectorErrorSchema = z
  .object({
    code: shortTextSchema,
    detail: explanationSchema,
    /** False for a rejection, and for an unknown outcome that must be looked up instead. */
    retryable: z.boolean(),
  })
  .strict();

export type ConnectorError = z.infer<typeof connectorErrorSchema>;

export const operationLookupSchema = z
  .object({
    found: z.boolean(),
    operationKey: operationKeySchema,
    status: operationStatusSchema,
    externalReference: z.string().min(1).max(200).optional(),
  })
  .strict();

export type OperationLookup = z.infer<typeof operationLookupSchema>;

/**
 * A read, execute or lookup call into one company integration. Execute and lookup
 * calls carry the operation key, so a repeated attempt can be deduplicated by the
 * provider and a timed-out write can be resolved by status instead of repeated.
 */
export const connectorRequestSchema = z
  .object({
    contractVersion: contractVersionSchema,
    invocationId: uuidSchema,
    connectorId: shortTextSchema,
    operation: connectorOperationSchema,
    companyId: uuidSchema,
    caseId: uuidSchema,
    action: actionKindSchema.optional(),
    operationId: uuidSchema.optional(),
    operationKey: operationKeySchema.optional(),
    parametersDigest: digestSchema.optional(),
    requestedAt: timestampSchema,
    correlationId: shortTextSchema,
    payload: parametersSchema,
  })
  .strict();

export type ConnectorRequest = z.infer<typeof connectorRequestSchema>;

export const connectorResponseSchema = z
  .object({
    contractVersion: contractVersionSchema,
    invocationId: uuidSchema,
    connectorId: shortTextSchema,
    operation: connectorOperationSchema,
    observedAt: timestampSchema,
    status: z.enum(['ok', 'rejected', 'failed', 'unknown']),
    data: parametersSchema.optional(),
    externalReference: z.string().min(1).max(200).optional(),
    error: connectorErrorSchema.optional(),
    lookup: operationLookupSchema.optional(),
  })
  .strict();

export type ConnectorResponse = z.infer<typeof connectorResponseSchema>;

export type ConnectorResponseStatus = ConnectorResponse['status'];

/** Context every connector call receives. It never carries verification secrets. */
export interface ConnectorContext {
  readonly companyId: string;
  readonly caseId: string;
  readonly correlationId: string;
  readonly operationId?: string;
  readonly operationKey?: string;
}

export type ConnectorReadResult<Data> =
  | { readonly status: 'ok'; readonly data: Data; readonly observedAt: string }
  | { readonly status: 'failed'; readonly error: ConnectorError; readonly observedAt: string };

/**
 * The outcome of a write. `unknown` means the request may have been applied; it is not
 * a rejection and it is not a success, and it must be reconciled before any retry.
 */
export type ConnectorExecutionResult<Data> =
  | {
      readonly status: 'confirmed';
      readonly externalReference: string;
      readonly data?: Data;
      readonly observedAt: string;
    }
  | { readonly status: 'rejected'; readonly error: ConnectorError; readonly observedAt: string }
  | { readonly status: 'failed'; readonly error: ConnectorError; readonly observedAt: string }
  | {
      readonly status: 'unknown';
      readonly error?: ConnectorError;
      readonly observedAt: string;
      readonly reason: 'timeout' | 'transport' | 'unparsable_response';
    };

export type ConnectorLookupResult =
  | { readonly status: 'found'; readonly lookup: OperationLookup; readonly observedAt: string }
  | { readonly status: 'not_found'; readonly observedAt: string }
  | { readonly status: 'unavailable'; readonly error: ConnectorError; readonly observedAt: string };

/** Scoped read of company records needed for a request. */
export interface ReadConnector<Request, Data> {
  readonly connectorId: string;
  read(request: Request, context: ConnectorContext): Promise<ConnectorReadResult<Data>>;
}

/** Approved, scoped write. The operation key is mandatory and reused on every retry. */
export interface ExecuteConnector<Request, Data> {
  readonly connectorId: string;
  readonly guarantees: { readonly idempotentWrite: boolean; readonly lookupSupported: boolean };
  execute(
    request: Request,
    context: ConnectorContext & { readonly operationKey: string },
  ): Promise<ConnectorExecutionResult<Data>>;
}

/** Status read for an operation key, used to resolve a timeout or a crash after dispatch. */
export interface OperationLookupConnector {
  readonly connectorId: string;
  lookupByOperationKey(operationKey: string, context: ConnectorContext): Promise<ConnectorLookupResult>;
}

/** True when the connector may be asked what happened to a write it may have applied. */
export function canResolveUnknownOutcome(guarantees: { lookupSupported: boolean }): boolean {
  return guarantees.lookupSupported;
}

/** The action and workflow a connector request was made for, used by execution traces. */
export interface ConnectorTrace {
  readonly connectorId: string;
  readonly action: ActionKind;
  readonly workflow: Workflow;
  readonly channel: Channel;
}

/**
 * Map a wire response onto the execution result union, so a timeout or an unparsable
 * body can never be mistaken for a rejection.
 */
export function executionResultFromResponse<Data>(response: ConnectorResponse): ConnectorExecutionResult<Data> {
  switch (response.status) {
    case 'ok':
      if (!response.externalReference) {
        return {
          status: 'unknown',
          observedAt: response.observedAt,
          reason: 'unparsable_response',
          error: {
            code: 'missing_reference',
            detail: 'the backend reported success without a reference',
            retryable: false,
          },
        };
      }
      return {
        status: 'confirmed',
        externalReference: response.externalReference,
        data: response.data as Data | undefined,
        observedAt: response.observedAt,
      };
    case 'rejected':
      return {
        status: 'rejected',
        observedAt: response.observedAt,
        error: response.error ?? { code: 'rejected', detail: 'the backend rejected the write', retryable: false },
      };
    case 'failed':
      return {
        status: 'failed',
        observedAt: response.observedAt,
        error: response.error ?? { code: 'failed', detail: 'the backend failed the write', retryable: true },
      };
    case 'unknown':
      return {
        status: 'unknown',
        observedAt: response.observedAt,
        reason: 'timeout',
        error: response.error ?? {
          code: 'unknown',
          detail: 'the backend did not report an outcome',
          retryable: false,
        },
      };
  }
}

/** Normalise an operation status coming from a connector lookup. */
export function toOperationStatus(value: z.infer<typeof operationStatusSchema>): OperationStatus {
  return value;
}
