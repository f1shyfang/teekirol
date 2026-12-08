import {
  CONTRACT_VERSION,
  connectorRequestSchema,
  type ConnectorContext,
  type ConnectorError,
  type ConnectorRequest,
  type ConnectorResponse,
} from '@teekirol/shared-types';

import type { RefundConnector } from './connector.js';

/**
 * Wire adapter for the shared `connector-request` / `connector-response` contract.
 *
 * The execution layer normally calls `RefundConnector` directly, because it lives in the
 * same process. This adapter exists so the refund connector can also be exercised and
 * reviewed as a wire endpoint: a request is validated against the published schema,
 * dispatched by operation, and answered with a schema-valid response. A response is only
 * `ok` when the connector itself observed a confirmation; an unknown outcome stays
 * `unknown`, and a rejection never carries a reference.
 */

function error(code: string, detail: string, retryable = false): ConnectorError {
  return { code, detail, retryable };
}

function envelope(request: ConnectorRequest, observedAt: string) {
  return {
    contractVersion: CONTRACT_VERSION,
    invocationId: request.invocationId,
    connectorId: request.connectorId,
    operation: request.operation,
    observedAt,
  };
}

function contextOf(request: ConnectorRequest): ConnectorContext {
  return {
    companyId: request.companyId,
    caseId: request.caseId,
    correlationId: request.correlationId,
    ...(request.operationId ? { operationId: request.operationId } : {}),
    ...(request.operationKey ? { operationKey: request.operationKey } : {}),
  };
}

function invalid(request: ConnectorRequest, at: string, detail: string): ConnectorResponse {
  return { ...envelope(request, at), status: 'rejected', error: error('invalid_request', detail) };
}

/**
 * Handle one connector request for a refund.
 *
 * Throws when the request itself does not satisfy the published contract; anything the
 * connector can answer without guessing becomes a response.
 */
export async function handleRefundConnectorRequest(
  connector: RefundConnector,
  rawRequest: unknown,
): Promise<ConnectorResponse> {
  const request = connectorRequestSchema.parse(rawRequest);
  const context = contextOf(request);
  const requestedAt = request.requestedAt;

  if (request.operation === 'execute') {
    if (!request.operationKey) {
      return invalid(request, requestedAt, 'an execute request must carry the operation key');
    }
    if (!request.parametersDigest) {
      return invalid(request, requestedAt, 'an execute request must carry the confirmed parameters digest');
    }
    const result = await connector.execute(
      {
        parameters: request.payload.parameters as never,
        confirmedParametersDigest: request.parametersDigest,
      },
      { ...context, operationKey: request.operationKey },
    );
    switch (result.status) {
      case 'confirmed':
        return {
          ...envelope(request, result.observedAt),
          status: 'ok',
          externalReference: result.externalReference,
          ...(result.data ? { data: result.data } : {}),
        };
      case 'rejected':
        return { ...envelope(request, result.observedAt), status: 'rejected', error: result.error };
      case 'failed':
        return { ...envelope(request, result.observedAt), status: 'failed', error: result.error };
      case 'unknown':
        return {
          ...envelope(request, result.observedAt),
          status: 'unknown',
          ...(result.error ? { error: result.error } : {}),
        };
    }
  }

  if (request.operation === 'lookup') {
    if (!request.operationKey) {
      return invalid(request, requestedAt, 'a lookup request must carry the operation key');
    }
    const result = await connector.lookupByOperationKey(request.operationKey, context);
    switch (result.status) {
      case 'found':
        return { ...envelope(request, result.observedAt), status: 'ok', lookup: result.lookup };
      case 'not_found':
        return {
          ...envelope(request, result.observedAt),
          status: 'failed',
          error: error('operation_not_found', 'the provider has no record of this operation key'),
        };
      case 'unavailable':
        return { ...envelope(request, result.observedAt), status: 'failed', error: result.error };
    }
  }

  const read = await connector.read({ paymentId: String(request.payload.paymentId ?? '') }, context);
  if (read.status === 'ok') {
    return { ...envelope(request, read.observedAt), status: 'ok', data: read.data };
  }
  return { ...envelope(request, read.observedAt), status: 'failed', error: read.error };
}
