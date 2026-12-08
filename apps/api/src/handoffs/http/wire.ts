import { HttpException, HttpStatus } from '@nestjs/common';
import { caseStatusSchema, workflowSchema, type CaseStatus, type Workflow } from '@teekirol/shared-types';

import type { QueueWaitReason } from '../domain/queue.js';
import type { CaseQueueQuery } from '../domain/queue.js';
import type { OperatorErrorCode, OperatorResult } from '../domain/results.js';

/** Success envelope. The web route client mirrors these view objects. */
export interface ApiEnvelope<T> {
  readonly data: T;
}

export interface ApiErrorBody {
  readonly error: {
    readonly code: OperatorErrorCode;
    readonly message: string;
    readonly detail?: string;
    readonly blockedReason?: string;
  };
}

const STATUS_BY_CODE: Readonly<Record<OperatorErrorCode, HttpStatus>> = {
  unauthenticated: HttpStatus.UNAUTHORIZED,
  invalid_request: HttpStatus.BAD_REQUEST,
  forbidden: HttpStatus.FORBIDDEN,
  not_found: HttpStatus.NOT_FOUND,
  stale_claim: HttpStatus.CONFLICT,
  blocked: HttpStatus.CONFLICT,
  conflict: HttpStatus.CONFLICT,
  upstream_unavailable: HttpStatus.SERVICE_UNAVAILABLE,
};

/**
 * Return the success envelope or throw the HTTP failure for the use-case result.
 *
 * One mapping keeps the web client's error handling to a single shape, and a blocked
 * action is a 409 with the reason, never a 200 with an empty body.
 */
export function unwrap<T>(result: OperatorResult<T>): ApiEnvelope<T> {
  if (result.ok) return { data: result.value };
  const body: ApiErrorBody = {
    error: {
      code: result.error.code,
      message: result.error.message,
      ...(result.error.detail === undefined ? {} : { detail: result.error.detail }),
      ...(result.error.blockedReason === undefined ? {} : { blockedReason: result.error.blockedReason }),
    },
  };
  throw new HttpException(body, STATUS_BY_CODE[result.error.code]);
}

export function badRequest(message: string, detail: string): never {
  const body: ApiErrorBody = { error: { code: 'invalid_request', message, detail } };
  throw new HttpException(body, HttpStatus.BAD_REQUEST);
}

const WAIT_REASONS: readonly QueueWaitReason[] = [
  'uncertain_operation',
  'approval_required',
  'identity_unresolved',
  'customer_requested_transfer',
  'awaiting_operator',
  'awaiting_backend',
  'awaiting_customer',
  'automation',
  'resolved',
];

type QueryValue = string | readonly string[] | undefined;

/** Parse the queue query string, rejecting unknown enum values instead of dropping them. */
export function parseQueueQuery(query: Readonly<Record<string, QueryValue>>): CaseQueueQuery {
  const statusValues = toList(query.status);
  const statuses: CaseStatus[] = [];
  for (const value of statusValues) {
    const parsed = caseStatusSchema.safeParse(value);
    if (!parsed.success) badRequest('The status filter is not valid.', `Unknown case status ${JSON.stringify(value)}.`);
    statuses.push(parsed.data);
  }

  const workflowValues = toList(query.workflow);
  if (workflowValues.length > 1) badRequest('The workflow filter is not valid.', 'Choose one workflow.');
  let workflow: Workflow | undefined;
  if (workflowValues.length === 1) {
    const parsed = workflowSchema.safeParse(workflowValues[0]);
    if (!parsed.success) badRequest('The workflow filter is not valid.', `Unknown workflow ${JSON.stringify(workflowValues[0])}.`);
    workflow = parsed.data;
  }

  const waitReasonValues = toList(query.waitReason ?? query.waitReasons);
  const waitReasons: QueueWaitReason[] = [];
  for (const value of waitReasonValues) {
    if (!WAIT_REASONS.includes(value as QueueWaitReason)) {
      badRequest('The queue reason filter is not valid.', `Unknown queue reason ${JSON.stringify(value)}.`);
    }
    waitReasons.push(value as QueueWaitReason);
  }

  const limitValues = toList(query.limit);
  let limit: number | undefined;
  if (limitValues.length > 1) badRequest('The limit is not valid.', 'Provide one limit.');
  if (limitValues.length === 1) {
    const parsed = Number(limitValues[0]);
    if (!Number.isInteger(parsed) || parsed < 1) badRequest('The limit is not valid.', 'limit must be a positive integer.');
    limit = parsed;
  }

  const assignedValues = toList(query.assignedTo);
  if (assignedValues.length > 1) badRequest('The assigned filter is not valid.', 'Choose me or anyone.');
  const assignedRaw = assignedValues[0];
  if (assignedRaw !== undefined && assignedRaw !== 'me' && assignedRaw !== 'anyone') {
    badRequest('The assigned filter is not valid.', 'assignedTo must be me or anyone.');
  }

  return {
    ...(statuses.length === 0 ? {} : { statuses }),
    ...(workflow === undefined ? {} : { workflow }),
    ...(waitReasons.length === 0 ? {} : { waitReasons }),
    ...(assignedRaw === 'me' ? { assignedTo: 'me' as const } : {}),
    ...(limit === undefined ? {} : { limit }),
  };
}

/** Request bodies are untrusted: read only the fields this module understands. */
export function readObject(body: unknown): Readonly<Record<string, unknown>> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    badRequest('The request body is not valid.', 'Send a JSON object.');
  }
  return body as Readonly<Record<string, unknown>>;
}

export function readClaimVersion(body: Readonly<Record<string, unknown>>): number {
  const value = body.expectedClaimVersion;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    badRequest(
      'The claim version is missing.',
      'Send the claim version you saw when opening the case so a concurrent claim is detected.',
    );
  }
  return value;
}

export function readNote(body: Readonly<Record<string, unknown>>, maximum = 500): string | undefined {
  const value = body.note;
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maximum) {
    badRequest('The note is not valid.', `A note must be between 1 and ${maximum} characters.`);
  }
  return value;
}

export function readString(body: Readonly<Record<string, unknown>>, field: string, maximum = 500): string {
  const value = body[field];
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maximum) {
    badRequest(`The ${field} field is not valid.`, `${field} must be between 1 and ${maximum} characters.`);
  }
  return value;
}

export function readOptionalString(
  body: Readonly<Record<string, unknown>>,
  field: string,
  maximum = 500,
): string | undefined {
  if (body[field] === undefined) return undefined;
  return readString(body, field, maximum);
}

function toList(value: QueryValue): string[] {
  if (value === undefined) return [];
  if (typeof value === 'string') return value.length === 0 ? [] : [value];
  return value.filter((entry) => entry.length > 0);
}
