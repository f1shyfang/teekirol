import { createHash, createHmac, randomUUID } from 'node:crypto';

/**
 * The request binding the API presents to the conversation service (`apps/ai-service`).
 *
 * A bearer token says "this caller may knock"; it does not say which tenant the call is for and
 * it does not pin the bytes that were sent. This module produces the second half: a short-lived
 * HMAC over the exact method, path, tenant, issue time and body bytes, with a key derived from
 * the fixture-only service credential under its own domain.
 *
 * The rules are deliberately mechanical so a second runtime can implement them from this file
 * alone. `apps/ai-service/app/boundary.py` is that implementation, and
 * `fixtures/boundary/v1/boundary-cases.json` holds cases both sides assert:
 *
 *     key        = HMAC-SHA256(secret, "teekirol/ai-service/request-binding/key/v1")
 *     message    = "teekirol/ai-service/request-binding/message/v1" NL METHOD NL path NL
 *                  lower(companyId) NL lower(requestId) NL stage NL issuedAt NL
 *                  hex(sha256(body bytes))
 *     signature  = "v1=" + hex(HMAC-SHA256(key, message))
 *
 * The secret never leaves the process: only the four headers cross the boundary, and the key
 * version travels beside a stored fingerprint rather than beside the key.
 */

export const SERVICE_BOUNDARY_KEY_DOMAIN = 'teekirol/ai-service/request-binding/key/v1';
export const SERVICE_BOUNDARY_MESSAGE_DOMAIN = 'teekirol/ai-service/request-binding/message/v1';
export const SERVICE_BOUNDARY_SIGNATURE_VERSION = 'v1';

/** Header names, lower-case as node presents them. */
export const SERVICE_BOUNDARY_HEADERS = Object.freeze({
  company: 'x-teekirol-company',
  requestId: 'x-teekirol-request-id',
  issuedAt: 'x-teekirol-issued-at',
  signature: 'x-teekirol-signature',
});

/**
 * The logical stage a call performs, signed beside the request id.
 *
 * A signature obtained for one stage cannot be presented as another, even on a route that
 * would accept the same body. `apps/ai-service/app/boundary.py` derives the same five names
 * from the authenticated method and path.
 */
export const SERVICE_BOUNDARY_STAGES = Object.freeze({
  turn: 'turn',
  turnRead: 'turn_read',
  results: 'results',
  resultsRead: 'results_read',
  /**
   * The read-only held-reply handler: one closed held-turn view in, one typed draft out.
   *
   * It is its own stage because its body is not a turn: it names no actor, case, proposal,
   * operation, handoff or booking fact, and a draft it returns records nothing. A signature
   * obtained for a turn cannot compose a held reply, and a held-reply signature cannot open a turn.
   */
  heldReply: 'held_reply',
});

export type ServiceBoundaryStage =
  (typeof SERVICE_BOUNDARY_STAGES)[keyof typeof SERVICE_BOUNDARY_STAGES];

/** The stage this service expects for a route, or `null` when there is no such route. */
export function serviceBoundaryStage(method: string, path: string): ServiceBoundaryStage | null {
  const verb = method.toUpperCase();
  if (verb === 'POST') {
    if (path === '/v1/turns') return SERVICE_BOUNDARY_STAGES.turn;
    if (/^\/v1\/turns\/[^/]+\/results$/.test(path)) return SERVICE_BOUNDARY_STAGES.results;
    if (path === '/v1/held-replies') return SERVICE_BOUNDARY_STAGES.heldReply;
    return null;
  }
  if (verb === 'GET') {
    if (/^\/v1\/turns\/[^/]+\/results$/.test(path)) return SERVICE_BOUNDARY_STAGES.resultsRead;
    if (/^\/v1\/turns\/[^/]+$/.test(path)) return SERVICE_BOUNDARY_STAGES.turnRead;
    // The read-only readiness answer of the held-reply fixture, on the held-reply stage. It shares
    // that stage's name rather than widening the closed set: the method and the path are signed as
    // well, so a draft's binding can never be presented as this read, or this read as a draft, and
    // the answer itself names no tenant, input, model or case.
    if (path === '/v1/held-replies/readiness') return SERVICE_BOUNDARY_STAGES.heldReply;
  }
  return null;
}

/** A captured call stops being replayable after this long. */
export const SERVICE_BOUNDARY_MAX_SKEW_SECONDS = 300;

/** The shortest secret the derivation accepts, matching the Python side. */
export const SERVICE_BOUNDARY_MIN_SECRET_LENGTH = 16;

export class ServiceBoundaryKeyError extends Error {
  constructor(detail: string) {
    super(`the conversation service boundary key is unusable: ${detail}`);
    this.name = 'ServiceBoundaryKeyError';
  }
}

/** The derived request-binding key. Never log, return or store this value. */
export function deriveServiceBoundaryKey(secret: string): Buffer {
  if (typeof secret !== 'string' || secret.trim().length < SERVICE_BOUNDARY_MIN_SECRET_LENGTH) {
    throw new ServiceBoundaryKeyError(
      `the secret must carry at least ${SERVICE_BOUNDARY_MIN_SECRET_LENGTH} characters`,
    );
  }
  return createHmac('sha256', secret.trim()).update(SERVICE_BOUNDARY_KEY_DOMAIN, 'utf8').digest();
}

/** The canonical `issuedAt` both runtimes sign: UTC with milliseconds. */
export function boundaryIssuedAt(now: Date = new Date()): string {
  return now.toISOString().replace(/\.(\d{3})\d*Z$/, '.$1Z');
}

export function boundaryBodyDigest(body: string | Uint8Array): string {
  return createHash('sha256').update(body).digest('hex');
}

export interface ServiceBoundaryMessageInput {
  readonly method: string;
  readonly path: string;
  readonly companyId: string;
  readonly requestId: string;
  readonly stage: ServiceBoundaryStage;
  readonly issuedAt: string;
  readonly body: string | Uint8Array;
}

/** The exact bytes the signature covers. */
export function serviceBoundaryMessage(input: ServiceBoundaryMessageInput): string {
  return [
    SERVICE_BOUNDARY_MESSAGE_DOMAIN,
    input.method.toUpperCase(),
    input.path,
    input.companyId.toLowerCase(),
    input.requestId.toLowerCase(),
    input.stage,
    input.issuedAt,
    boundaryBodyDigest(input.body),
  ].join('\n');
}

export function serviceBoundarySignature(key: Buffer, input: ServiceBoundaryMessageInput): string {
  const mac = createHmac('sha256', key).update(serviceBoundaryMessage(input), 'utf8').digest('hex');
  return `${SERVICE_BOUNDARY_SIGNATURE_VERSION}=${mac}`;
}

export interface ServiceBoundaryRequestInput
  extends Omit<ServiceBoundaryMessageInput, 'issuedAt' | 'requestId' | 'stage'> {
  readonly secret: string;
  readonly requestId?: string;
  /** Defaults to the stage this service expects for the method and path. */
  readonly stage?: ServiceBoundaryStage;
  readonly issuedAt?: string;
  readonly now?: Date;
}

/**
 * The headers one `/v1/*` call must carry.
 *
 * `body` is the exact serialized body that will be sent: a digest of different bytes cannot
 * verify, so a caller cannot sign a payload and send another.
 */
export function serviceBoundaryHeaders(input: ServiceBoundaryRequestInput): Record<string, string> {
  const key = deriveServiceBoundaryKey(input.secret);
  const issuedAt = input.issuedAt || boundaryIssuedAt(input.now ?? new Date());
  const requestId = input.requestId ?? randomUUID();
  const stage = input.stage ?? serviceBoundaryStage(input.method, input.path);
  if (stage === null) {
    throw new ServiceBoundaryKeyError(`${input.method.toUpperCase()} ${input.path} has no signed stage`);
  }
  return {
    [SERVICE_BOUNDARY_HEADERS.company]: input.companyId,
    [SERVICE_BOUNDARY_HEADERS.requestId]: requestId,
    [SERVICE_BOUNDARY_HEADERS.issuedAt]: issuedAt,
    [SERVICE_BOUNDARY_HEADERS.signature]: serviceBoundarySignature(key, {
      ...input,
      requestId,
      stage,
      issuedAt,
    }),
  };
}
