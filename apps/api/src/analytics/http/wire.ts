import {
  analyticsIntervalSchema,
  coachingReviewDecisionSchema,
  holdDispositionKindSchema,
  qaCorrectedFactSchema,
  qaReviewDispositionSchema,
  topicAssignmentStateSchema,
  type AnalyticsInterval,
  type CoachingReviewDecision,
  type HoldDispositionKind,
  type QaReviewDisposition,
  type TopicAssignmentState,
} from '@teekirol/shared-types';

import type { OverviewPage } from './ports.js';
import { badRequest } from '../../handoffs/http/wire.js';

/**
 * Request parsing for the analytics routes.
 *
 * Each reader understands exactly the fields its command needs and rejects anything else
 * it cannot check. Nothing here reads an actor, a role, a company or a case list from the
 * body: those come from the session guard and the route. The revision, evidence generation
 * and request key are required rather than defaulted, so a client cannot review the current
 * revision by accident.
 */

export function readObject(body: unknown): Readonly<Record<string, unknown>> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    badRequest('The request body is not valid.', 'Send a JSON object.');
  }
  return body as Readonly<Record<string, unknown>>;
}

/** The revision the reviewer saw, which the store compares and swaps. */
export function readRevision(body: Readonly<Record<string, unknown>>): number {
  return readPositiveInteger(body, 'revision', 'Send the revision you reviewed so a stale decision is refused.');
}

/** A newly opened hold has revision zero until its first disposition. */
export function readHoldRevision(body: Readonly<Record<string, unknown>>): number {
  const revision = body['revision'];
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0) {
    badRequest('The revision field is not valid.', 'Send the hold revision you reviewed.');
  }
  return revision;
}

/** The evidence generation the reviewer read; a moved generation means a different decision. */
export function readEvidenceGeneration(body: Readonly<Record<string, unknown>>): number {
  return readPositiveInteger(
    body,
    'evidenceGeneration',
    'Send the evidence generation shown with the result you reviewed.',
  );
}

/** Opaque revision that binds all contributing proposal evidence. */
export function readProposalEvidenceRevision(body: Readonly<Record<string, unknown>>): string | undefined {
  const value = body.evidenceRevision;
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(value)) {
    badRequest('The proposal evidence revision is invalid.', 'Reload the proposal before reviewing it.');
  }
  return value;
}

/** Idempotency key: a retried request returns the recorded decision instead of a second one. */
export function readRequestKey(body: Readonly<Record<string, unknown>>): string {
  const value = body.requestKey;
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{8,120}$/.test(value)) {
    badRequest(
      'The request key is missing.',
      'Send a request key of 8 to 120 characters from letters, digits, dot, colon, underscore or hyphen.',
    );
  }
  return value;
}

/** The reviewer's own words, bounded and never echoed into a report. */
export function readReason(body: Readonly<Record<string, unknown>>, maximum = 500): string {
  const value = body.reason;
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maximum) {
    badRequest('The reason is not valid.', `A reason must be between 1 and ${maximum} characters.`);
  }
  return value;
}

export function readAssessmentId(body: Readonly<Record<string, unknown>>): string {
  const id = body.assessmentId;
  if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
    badRequest('The assessment reference is invalid.', 'Reload the case before reviewing the result.');
  }
  return id.toLowerCase();
}

export function readAssessmentCorrection(body: Readonly<Record<string, unknown>>, disposition: QaReviewDisposition) {
  if (body.correction === undefined) return {};
  const fact = qaCorrectedFactSchema.safeParse(body.correction);
  if (disposition !== 'corrected' || !fact.success) {
    badRequest('The correction evidence is invalid.', 'Choose a retained reply and a supported correction.');
  }
  return { correction: fact.data };
}

export function readAssessmentTarget(body: Readonly<Record<string, unknown>>, disposition: QaReviewDisposition) {
  if (disposition !== 'regrade_requested') {
    if (body.targetRubric !== undefined) badRequest('A target rubric is only used for versioned regrades.', 'Remove the target to record a review or dispute.');
    return {};
  }
  const scope = readObject(body.targetRubric);
  const { id, version } = scope;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_.-]{1,64}$/.test(id) ||
      typeof version !== 'string' || !/^[a-zA-Z0-9_.-]{1,20}$/.test(version)) {
    badRequest('The target rubric is invalid.', 'Name a published rubric and its version.');
  }
  return { targetRubric: { id, version } };
}

export function readAssessmentDisposition(body: Readonly<Record<string, unknown>>): QaReviewDisposition {
  const parsed = qaReviewDispositionSchema.safeParse(body.disposition);
  if (!parsed.success) {
    badRequest('The review disposition is not valid.', 'Choose a review, dispute or versioned regrade.');
  }
  return parsed.data;
}

export function readProposalEdits(body: Readonly<Record<string, unknown>>) {
  const evidenceRevision = readProposalEvidenceRevision(body);
  if (evidenceRevision === undefined) badRequest('The evidence revision is missing.', 'Reload the draft and try again.');
  const recommendation = body.recommendation;
  const trialMetric = body.trialMetric;
  if (typeof recommendation !== 'string' || recommendation.trim().length === 0 || recommendation.length > 2000 ||
      typeof trialMetric !== 'string' || trialMetric.trim().length === 0 || trialMetric.length > 2000) {
    badRequest('Complete both revised fields.', 'Use one to 2,000 characters per field.');
  }
  return { evidenceRevision, recommendation, trialMetric };
}

export function readProposalDecision(body: Readonly<Record<string, unknown>>): CoachingReviewDecision {
  const parsed = coachingReviewDecisionSchema.safeParse(body.decision);
  if (!parsed.success) {
    badRequest('The review decision is not valid.', 'decision must be accept, reject or request_edits.');
  }
  return parsed.data;
}

export function readHoldDispositionKind(body: Readonly<Record<string, unknown>>): HoldDispositionKind {
  const parsed = holdDispositionKindSchema.safeParse(body.disposition);
  if (!parsed.success) {
    badRequest(
      'The hold disposition is not valid.',
      'disposition must be clear_harmless, clear_corroborated, exclude_transfer_request, exclude_wrong_effect or remain_disputed.',
    );
  }
  return parsed.data;
}

/** A topic override names its topic exactly when it assigns one. */
export function readTopicOverride(body: Readonly<Record<string, unknown>>): {
  readonly state: TopicAssignmentState;
  readonly topicId?: string;
} {
  const parsed = topicAssignmentStateSchema.safeParse(body.state);
  if (!parsed.success) {
    badRequest('The topic state is not valid.', 'state must be assigned, unknown, ambiguous or insufficient.');
  }
  const topicId = body.topicId;
  if (parsed.data === 'assigned') {
    if (typeof topicId !== 'string' || topicId.length === 0 || topicId.length > 64) {
      badRequest('The topic is missing.', 'An assigned override names the topic id it assigns.');
    }
    return { state: parsed.data, topicId };
  }
  if (topicId !== undefined) {
    badRequest('The topic is not valid.', `A ${parsed.data} override names no topic.`);
  }
  return { state: parsed.data };
}

/** Publication names the version it makes current and the instant it applies from. */
export function readPublication(body: Readonly<Record<string, unknown>>): {
  readonly version: string;
  readonly effectiveFrom: string;
  readonly digest: string;
} {
  const version = body.version;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    badRequest('The version is not valid.', 'Send a version such as 1.0.0.');
  }
  const effectiveFrom = body.effectiveFrom;
  if (typeof effectiveFrom !== 'string' || Number.isNaN(Date.parse(effectiveFrom))) {
    badRequest('The effective time is not valid.', 'Send an ISO 8601 instant for effectiveFrom.');
  }
  const digest = body.digest;
  if (typeof digest !== 'string' || !/^[A-Za-z0-9:_-]{16,120}$/.test(digest)) {
    badRequest('The definition digest is missing.', 'Send the digest of the definition you are publishing.');
  }
  return { version, effectiveFrom, digest };
}

const DEFAULT_LIMIT = 20;
const MAXIMUM_LIMIT = 50;

/**
 * The cohort interval and the page size.
 *
 * Both ends of the interval are required: the API does not guess which weeks an operator
 * meant, so two consoles cannot report different cohorts for the same URL. The window is
 * half-open, as every analytics interval is.
 */
export function parseOverviewQuery(query: Readonly<Record<string, unknown>>): {
  readonly interval: AnalyticsInterval;
  readonly page: OverviewPage;
} {
  const interval = analyticsIntervalSchema.safeParse({ from: query.from, to: query.to });
  if (!interval.success) {
    badRequest(
      'The report interval is not valid.',
      'Send from and to as ISO 8601 instants with from before to.',
    );
  }

  const rawLimit = query.limit;
  let limit = DEFAULT_LIMIT;
  if (rawLimit !== undefined) {
    const parsed = typeof rawLimit === 'string' ? Number(rawLimit) : Number.NaN;
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAXIMUM_LIMIT) {
      badRequest('The page size is not valid.', `limit must be a whole number from 1 to ${MAXIMUM_LIMIT}.`);
    }
    limit = parsed;
  }

  const rawCursor = query.cursor;
  if (rawCursor !== undefined && (typeof rawCursor !== 'string' || rawCursor.length === 0 || rawCursor.length > 200)) {
    badRequest('The page cursor is not valid.', 'Send the cursor the previous page returned.');
  }

  return {
    interval: interval.data,
    page: { limit, ...(typeof rawCursor === 'string' ? { cursor: rawCursor } : {}) },
  };
}

function readPositiveInteger(
  body: Readonly<Record<string, unknown>>,
  field: string,
  detail: string,
): number {
  const value = body[field];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    badRequest(`The ${field} field is not valid.`, detail);
  }
  return value;
}
