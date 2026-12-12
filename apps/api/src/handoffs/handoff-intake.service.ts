import type { ConciergeTransactionScope } from '@teekirol/db';
import { deterministicUuid } from '@teekirol/integrations';
import {
  CONTRACT_VERSION,
  explanationSchema,
  handoffReasonSchema,
  handoffSchema,
  timestampSchema,
  uuidSchema,
  type AuditEvent,
  type Handoff,
  type HandoffReason,
  type HandoffStatus,
  type ServiceCase,
} from '@teekirol/shared-types';

import {
  buildHandoffView,
  deriveNextStep,
  verificationStatusOf,
  verificationSummaryStatus,
  type HandoffView,
} from './domain/detail.js';
import type { HandoffRecordPort, OperatorAuditPort, OperatorCaseStore, OperatorRuntime } from './domain/ports.js';
import { systemRuntime } from './domain/runtime.js';
import {
  conflict,
  errorDetail,
  fail,
  notFound,
  ok,
  type OperatorResult,
} from './domain/results.js';

export interface HandoffIntakePorts {
  readonly caseStore: OperatorCaseStore;
  readonly handoffRecords: HandoffRecordPort;
  readonly audit: OperatorAuditPort;
}

export interface RequestHandoffInput {
  readonly companyId: string;
  readonly caseId: string;
  /**
   * Who asked for the transfer. A customer asking for a transfer is recorded without an
   * attempted write: the handoff stays `requested` and automation is not paused until an
   * operator accepts it.
   */
  readonly requestedBy: {
    readonly kind: 'customer' | 'automation' | 'operator';
    readonly actorId?: string;
  };
  readonly reason: HandoffReason;
  /** Defaults to the case's own request summary. */
  readonly requestSummary?: string;
  /** Defaults to a next step derived from the case records. */
  readonly nextStep?: string;
}

export interface HandoffRequestOutcome {
  readonly handoff: HandoffView;
  /** True when an open handoff for this case was returned instead of a new one. */
  readonly reused: boolean;
}

/**
 * One customer's request for an adviser, already authorised by the caller.
 *
 * The caller proves the verified customer, the read-and-handoff capability and the guard
 * recheck before it reaches this method, and holds the conversation and the tenant case
 * locked in the transaction it passes; nothing here authenticates, reads the guard or opens
 * a transaction of its own.
 */
export interface ConversationHandoffRequest {
  readonly companyId: string;
  readonly caseId: string;
  /** The verified customer actor the caller authorised. */
  readonly actorId: string;
  /** The instant the request was made, as the caller's already-read clock value. */
  readonly at: string | Date;
}

/** The queue item that answers this request: created now, or the one that already stands. */
export interface ConversationHandoffQueued {
  readonly kind: 'requested';
  readonly status: HandoffStatus;
  /** False when the existing queue item was proved and reused instead of a new record. */
  readonly created: boolean;
}

/** The case cannot queue another request: it is closed, or its handoff already ended. */
export interface ConversationHandoffClosed {
  readonly kind: 'closed';
}

export type ConversationHandoffOutcome = ConversationHandoffQueued | ConversationHandoffClosed;

/** The bounded reasons a request is refused. No detail from the records is carried out. */
export type ConversationHandoffFailure =
  | 'invalid_request'
  | 'case_unavailable'
  | 'request_unproven'
  /** The case is not one a new request may be queued on: its owner or its origin is not this method's. */
  | 'ownership_unproven'
  | 'binding_mismatch'
  | 'audit_unavailable'
  | 'audit_conflict';

/**
 * A refused request.
 *
 * It is thrown, never returned, because the caller owns the transaction: throwing is what rolls
 * back the handoff record, the audit event and the case status together, so a refusal cannot
 * commit part of a request.
 */
export class ConversationHandoffError extends Error {
  readonly reason: ConversationHandoffFailure;

  constructor(reason: ConversationHandoffFailure) {
    super(`conversation handoff request refused: ${reason}`);
    this.name = 'ConversationHandoffError';
    this.reason = reason;
  }
}

const REQUESTED_BY_KINDS: readonly RequestHandoffInput['requestedBy']['kind'][] = [
  'customer',
  'automation',
  'operator',
];

/**
 * Records a handoff request before any operator owns the case.
 *
 * Used by channels and automation when a customer asks for a person, and by the operator
 * console when an operator logs a customer's spoken request. It writes one `requested`
 * handoff with a summary read from the case records, and does nothing else: no ownership
 * change, no pause and no backend call. A repeated request returns the open handoff, so
 * duplicate channel deliveries cannot create two queue items.
 */
export class HandoffIntakeService {
  private readonly caseStore: OperatorCaseStore;
  private readonly handoffRecords: HandoffRecordPort;
  private readonly audit: OperatorAuditPort;
  private readonly runtime: OperatorRuntime;

  constructor(ports: HandoffIntakePorts, runtime: OperatorRuntime = systemRuntime) {
    this.caseStore = ports.caseStore;
    this.handoffRecords = ports.handoffRecords;
    this.audit = ports.audit;
    this.runtime = runtime;
  }

  async requestHandoff(input: RequestHandoffInput): Promise<OperatorResult<HandoffRequestOutcome>> {
    try {
      const invalid = validateRequest(input);
      if (invalid !== null) return fail(invalid);

      const now = this.runtime.now();
      const snapshot = await this.caseStore.findSnapshot(input.companyId, input.caseId, now);
      if (snapshot === null || snapshot.case.companyId !== input.companyId) return notFound();
      if (snapshot.case.status === 'resolved' || snapshot.case.status === 'closed') {
        return conflict(
          'This case is already resolved.',
          'A resolved case does not need a handoff; start a new case for a new request.',
        );
      }

      const existing = await this.handoffRecords.findActive(input.companyId, input.caseId);
      if (existing !== null && existing.caseId === input.caseId && existing.companyId === input.companyId) {
        return ok({ handoff: buildHandoffView(existing), reused: true });
      }

      const handoff = requestedHandoffRecord({
        handoffId: this.runtime.newId(),
        companyId: input.companyId,
        caseId: input.caseId,
        createdAt: now,
        reason: input.reason,
        requestedBy: {
          kind: input.requestedBy.kind,
          ...(input.requestedBy.actorId === undefined ? {} : { actorId: input.requestedBy.actorId }),
        },
        summary: {
          request: input.requestSummary ?? snapshot.case.request.summary,
          verificationStatus: verificationStatusOf(snapshot, now),
          ...(snapshot.decision === undefined ? {} : { policyDecisionId: snapshot.decision.decisionId }),
          attemptedOperationIds: snapshot.operations.map((operation) => operation.operationId).slice(0, 20),
          nextStep: input.nextStep ?? deriveNextStep(snapshot, now),
        },
      });

      const stored = await this.handoffRecords.create(handoff);
      await this.recordAudit(input.companyId, input.caseId, input, now);
      return ok({ handoff: buildHandoffView(stored), reused: false });
    } catch (error) {
      return fail({
        code: 'upstream_unavailable',
        message: 'The handoff could not be recorded. Reload the case before trying again.',
        detail: errorDetail(error),
      });
    }
  }

  /**
   * Queues one customer-requested handoff of a Conversations case inside the caller's transaction.
   *
   * The caller has already authenticated the verified customer, rechecked the guard and locked the
   * conversation and the tenant case, so this method only states the queue fact: it reads the
   * case's own status, its immutable origin and its handoff rows, reuses the request that already
   * stands when its immutable audit survives, and otherwise writes the request record, its exact
   * audit event and `awaiting_operator` together. A new request — and a `requested` row replayed
   * as one — is only written for a case automation still owns on its proven Conversations origin,
   * because a claimed case would not be made newly claimable by a second queue row. Every failure
   * throws, so nothing partial commits, and an unprovable existing row is never reported as a
   * committed request.
   */
  static async requestConversationHandoff(
    tx: ConciergeTransactionScope,
    input: ConversationHandoffRequest,
  ): Promise<ConversationHandoffOutcome> {
    const at = requestInstant(input);
    const serviceCase = await tx.cases.findById(input.companyId, input.caseId);
    if (serviceCase === null || serviceCase.companyId !== input.companyId) {
      throw new ConversationHandoffError('case_unavailable');
    }
    if (serviceCase.status === 'resolved' || serviceCase.status === 'closed') return { kind: 'closed' };

    const handoffId = conversationHandoffId(input.companyId, input.caseId);
    const rows = await tx.handoffs.listForCase(input.companyId, input.caseId);

    // A handoff that already ended holds this case's one derived request id, so no second request can
    // be recorded under it: the still-open case is answered as closed before any open row is considered,
    // and a queue item that stands beside an ended transfer is never replayed as this request.
    if (rows.some((row) => row.status === 'completed' || row.status === 'cancelled')) {
      return { kind: 'closed' };
    }

    const queued = rows.filter((row) => OPEN_HANDOFF_STATUSES.includes(row.status));
    // Two open rows for one case is a state this method never writes and cannot prove, so it is refused
    // rather than resolved to whichever row a scan happened to return first.
    if (queued.length > 1) throw new ConversationHandoffError('request_unproven');
    const existing = queued[0];
    if (existing !== undefined) {
      if (existing.handoffId !== handoffId || !isOwnQueuedRequest(existing, input, handoffId)) {
        throw new ConversationHandoffError('request_unproven');
      }
      if (!(await requestAuditSurvives(tx, input, existing))) {
        throw new ConversationHandoffError('request_unproven');
      }
      // A request the queue still holds is only reusable while the case is the queue's own case: a
      // `requested` row the case has already moved past is a queue item nobody would be shown.
      if (existing.status === 'requested') {
        if (serviceCase.status !== 'awaiting_operator') {
          throw new ConversationHandoffError('request_unproven');
        }
        await requireQueueableCase(tx, input, serviceCase);
      }
      return { kind: 'requested', status: existing.status, created: false };
    }

    await requireQueueableCase(tx, input, serviceCase);

    const record = requestedHandoffRecord({
      handoffId,
      companyId: input.companyId,
      caseId: input.caseId,
      createdAt: at,
      reason: 'customer_request',
      requestedBy: { kind: 'customer', actorId: input.actorId },
      summary: {
        request: CUSTOMER_REQUEST_SUMMARY,
        verificationStatus: verificationSummaryStatus(serviceCase.verification, at),
        attemptedOperationIds: [],
        nextStep: CUSTOMER_REQUEST_NEXT_STEP,
      },
    });

    const stored = await tx.cases.recordHandoff(record);
    if (!sameRequestRecord(stored, record)) throw new ConversationHandoffError('binding_mismatch');

    const appendExact = tx.audit.appendExact;
    if (appendExact === undefined) throw new ConversationHandoffError('audit_unavailable');
    const appended = await appendExact.call(tx.audit, {
      contractVersion: CONTRACT_VERSION,
      eventId: conversationHandoffRequestEventId(input.companyId, input.caseId, handoffId),
      companyId: input.companyId,
      caseId: input.caseId,
      occurredAt: at,
      kind: 'handoff_started',
      actorId: input.actorId,
      details: {
        handoffId,
        reason: 'customer_request',
        requestedByKind: 'customer',
        handoffRequestOnly: true,
      },
    });
    if (appended.kind === 'conflict') throw new ConversationHandoffError('audit_conflict');
    if (appended.kind !== 'appended') throw new ConversationHandoffError('request_unproven');

    const updated = await tx.cases.updateStatus(input.companyId, input.caseId, 'awaiting_operator', at);
    if (updated.caseId !== input.caseId || updated.status !== 'awaiting_operator') {
      throw new ConversationHandoffError('binding_mismatch');
    }

    return { kind: 'requested', status: 'requested', created: true };
  }

  private async recordAudit(
    companyId: string,
    caseId: string,
    input: RequestHandoffInput,
    occurredAt: string,
  ): Promise<void> {
    const event: AuditEvent = {
      contractVersion: CONTRACT_VERSION,
      eventId: this.runtime.newId(),
      companyId,
      caseId,
      occurredAt,
      kind: 'handoff_started',
      ...(input.requestedBy.actorId === undefined ? {} : { actorId: input.requestedBy.actorId }),
      details: {
        reason: input.reason,
        requestedByKind: input.requestedBy.kind,
        handoffRequestOnly: true,
      },
    };
    await this.audit.append(event);
  }
}

/**
 * One handoff record in the shape every request writes.
 *
 * A request is always `requested` and never pauses automation: accepting the transfer is what
 * pauses automated writes, and only an operator does that.
 */
function requestedHandoffRecord(input: {
  readonly handoffId: string;
  readonly companyId: string;
  readonly caseId: string;
  readonly createdAt: string;
  readonly reason: HandoffReason;
  readonly requestedBy: Handoff['requestedBy'];
  readonly summary: Handoff['summary'];
}): Handoff {
  return handoffSchema.parse({
    contractVersion: CONTRACT_VERSION,
    handoffId: input.handoffId,
    companyId: input.companyId,
    caseId: input.caseId,
    createdAt: input.createdAt,
    reason: input.reason,
    status: 'requested',
    requestedBy: input.requestedBy,
    summary: input.summary,
    automationPaused: false,
  });
}

/** The statuses of a handoff an operator has not finished, so the queue still holds it. */
const OPEN_HANDOFF_STATUSES: readonly HandoffStatus[] = ['requested', 'accepted', 'in_progress'];

/** The two fixed sentences a customer-requested transfer carries. */
const CUSTOMER_REQUEST_SUMMARY = 'Customer requested an adviser.';
const CUSTOMER_REQUEST_NEXT_STEP = 'An adviser can review the request.';

/**
 * The one queue item a Conversations case can request.
 *
 * The id is derived from the tenant and the case, so every process names the same record and a
 * duplicate request can only ever find the row that already answers for it. The domains are part
 * of the seed, so a handoff id and a request event id can never be the same UUID.
 */
export function conversationHandoffId(companyId: string, caseId: string): string {
  return deterministicUuid(`teekirol.conversations.handoff-request.v1:${companyId}:${caseId}`);
}

/**
 * The one audit event that proves that queue item's request.
 *
 * The seed names every fact the event belongs to — the tenant, the case and the immutable handoff id
 * this request derived — so the id is bound to all three explicitly rather than inferred from the
 * handoff's own seed: an event id read back for another case or another handoff can never be this
 * request's history.
 */
export function conversationHandoffRequestEventId(
  companyId: string,
  caseId: string,
  handoffId: string,
): string {
  return deterministicUuid(
    `teekirol.conversations.handoff-request-audit.v1:${companyId}:${caseId}:${handoffId}`,
  );
}

/** The caller's instant as an RFC 3339 timestamp, or a bounded refusal. */
function requestInstant(input: ConversationHandoffRequest): string {
  const at = typeof input.at === 'string' ? input.at : input.at.toISOString();
  if (
    !uuidSchema.safeParse(input.companyId).success ||
    !uuidSchema.safeParse(input.caseId).success ||
    !uuidSchema.safeParse(input.actorId).success ||
    !timestampSchema.safeParse(at).success
  ) {
    throw new ConversationHandoffError('invalid_request');
  }
  return at;
}

/**
 * Refuses a case a *new* request may not be queued on.
 *
 * A queue row is a request for an operator to pick up, so it is only written for a case automation still
 * owns on the one proven Conversations origin: an operator-owned case is not made newly claimable by a
 * second request, and a missing, ambiguous or otherwise contradictory origin or owner is a case this method
 * cannot prove. The refusal is thrown, so the caller's transaction rolls back instead of committing a queue
 * item nobody would be shown. An `accepted` or `in_progress` row is never re-judged here — that request is
 * already an operator's.
 */
async function requireQueueableCase(
  tx: ConciergeTransactionScope,
  input: ConversationHandoffRequest,
  serviceCase: ServiceCase,
): Promise<void> {
  const origin = await tx.origin.read(input.companyId, input.caseId);
  if (
    origin === null ||
    origin.origin !== 'conversations_v1' ||
    origin.classification !== 'proven' ||
    origin.capability !== 'read_and_handoff'
  ) {
    throw new ConversationHandoffError('ownership_unproven');
  }
  const owner = serviceCase.owner;
  if (owner.kind !== 'automation' || owner.ownerId !== undefined || owner.automationPaused) {
    throw new ConversationHandoffError('ownership_unproven');
  }
}

/**
 * Whether a still-queued row is exactly this customer's request, in a status the queue allows.
 *
 * A `requested` row has no acceptance instant, and an `accepted` or `in_progress` row has one:
 * a row whose status and timestamps disagree is not a queue state this method can report.
 */
function isOwnQueuedRequest(
  handoff: Handoff,
  input: ConversationHandoffRequest,
  handoffId: string,
): boolean {
  if (
    handoff.handoffId !== handoffId ||
    handoff.companyId !== input.companyId ||
    handoff.caseId !== input.caseId ||
    handoff.reason !== 'customer_request' ||
    handoff.requestedBy.kind !== 'customer' ||
    handoff.requestedBy.actorId !== input.actorId ||
    handoff.automationPaused
  ) {
    return false;
  }
  switch (handoff.status) {
    case 'requested':
      return handoff.acceptedAt === undefined;
    case 'accepted':
    case 'in_progress':
      return handoff.acceptedAt !== undefined;
    default:
      return false;
  }
}

/**
 * Whether the immutable request audit of a queued row still stands exactly.
 *
 * The event id is derived from the tenant, the case and the handoff, so the row under it is this
 * request's own history or somebody else's. Every fact the request committed is compared: company,
 * case, the verified actor, the reason, the request instant, the handoff it names and the
 * request-only marker, plus the two facts that make it the *request* event rather than any other
 * append: no operation is named, and the details are exactly the four the request writes. A row
 * that fails any of them proves nothing, and the caller must not report a queue item it cannot
 * prove.
 */
async function requestAuditSurvives(
  tx: ConciergeTransactionScope,
  input: ConversationHandoffRequest,
  handoff: Handoff,
): Promise<boolean> {
  const eventId = conversationHandoffRequestEventId(input.companyId, input.caseId, handoff.handoffId);
  const events = await tx.audit.listForCase(input.companyId, input.caseId);
  return events.some((event) => {
    const details = event.details;
    return (
      event.eventId === eventId &&
      event.kind === 'handoff_started' &&
      event.companyId === input.companyId &&
      event.caseId === input.caseId &&
      event.actorId === input.actorId &&
      event.operationId === undefined &&
      Date.parse(event.occurredAt) === Date.parse(handoff.createdAt) &&
      details !== undefined &&
      Object.keys(details).length === 4 &&
      details['handoffId'] === handoff.handoffId &&
      details['reason'] === 'customer_request' &&
      details['requestedByKind'] === 'customer' &&
      details['handoffRequestOnly'] === true
    );
  });
}

/** Whether the record the store returned is the exact request this method wrote. */
function sameRequestRecord(stored: Handoff, expected: Handoff): boolean {
  return (
    stored.handoffId === expected.handoffId &&
    stored.companyId === expected.companyId &&
    stored.caseId === expected.caseId &&
    stored.status === expected.status &&
    stored.reason === expected.reason &&
    stored.requestedBy.kind === expected.requestedBy.kind &&
    stored.requestedBy.actorId === expected.requestedBy.actorId &&
    stored.automationPaused === expected.automationPaused &&
    Date.parse(stored.createdAt) === Date.parse(expected.createdAt) &&
    stored.summary.request === expected.summary.request &&
    stored.summary.nextStep === expected.summary.nextStep &&
    stored.summary.verificationStatus === expected.summary.verificationStatus &&
    stored.summary.attemptedOperationIds.length === 0 &&
    stored.summary.policyDecisionId === undefined
  );
}

function validateRequest(input: RequestHandoffInput): {
  code: 'invalid_request';
  message: string;
  detail: string;
} | null {
  if (!uuidSchema.safeParse(input.companyId).success) {
    return { code: 'invalid_request', message: 'The handoff request is not valid.', detail: 'companyId must be a UUID.' };
  }
  if (!uuidSchema.safeParse(input.caseId).success) {
    return { code: 'invalid_request', message: 'The handoff request is not valid.', detail: 'caseId must be a UUID.' };
  }
  if (!handoffReasonSchema.safeParse(input.reason).success) {
    return {
      code: 'invalid_request',
      message: 'The handoff request is not valid.',
      detail: 'reason must be a contract handoff reason.',
    };
  }
  if (!REQUESTED_BY_KINDS.includes(input.requestedBy.kind)) {
    return {
      code: 'invalid_request',
      message: 'The handoff request is not valid.',
      detail: 'requestedBy.kind must be customer, automation or operator.',
    };
  }
  if (input.requestedBy.actorId !== undefined && !uuidSchema.safeParse(input.requestedBy.actorId).success) {
    return {
      code: 'invalid_request',
      message: 'The handoff request is not valid.',
      detail: 'requestedBy.actorId must be a UUID.',
    };
  }
  if (input.requestSummary !== undefined && (input.requestSummary.length < 1 || input.requestSummary.length > 8000)) {
    return {
      code: 'invalid_request',
      message: 'The handoff request is not valid.',
      detail: 'requestSummary must be between 1 and 8000 characters.',
    };
  }
  if (input.nextStep !== undefined && !explanationSchema.safeParse(input.nextStep).success) {
    return {
      code: 'invalid_request',
      message: 'The handoff request is not valid.',
      detail: 'nextStep must be between 1 and 500 characters.',
    };
  }
  return null;
}
