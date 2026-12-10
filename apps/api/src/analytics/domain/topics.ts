/**
 * Literal topic assignment for one ticket.
 *
 * The slice assigns one primary driver per ticket from the expressed reason for contact.
 * The phrases are the company's own taxonomy; the matching, normalisation and offset map
 * come from the shared analytics contracts, so a citation points at the characters of the
 * stored message rather than at a normalised copy of it.
 *
 * The reason for contact is the earliest customer turn that matches anything. A turn that
 * matches two topics is ambiguous rather than resolved by order, because the fixture
 * taxonomy promises a single unique match; later turns are secondary labels and stay
 * outside the primary totals. No match is `unknown`, and a ticket whose customer material
 * is empty — or incomplete when nothing matched — is `insufficient`, never a guess.
 */
import {
  matchTopicPhrases,
  normalizeAnalyticsText,
  evidenceScopeIssues,
  type AnalyticsEvidencePointer,
  type AnalyticsSubject,
  type TaxonomyVersion,
  type TopicCandidate,
  type TopicUnknownReason,
  type TurnAuthorKind,
} from '@teekirol/shared-types';

import { domainInputDigest, textFingerprint } from './input-digest.js';

/** One turn of the ticket, in canonical order. */
export interface TopicTurnFacts {
  readonly messageId: string;
  /** Canonical rank of `(createdAt, messageId)`. */
  readonly sequence: number;
  readonly issuedAt: string;
  readonly author: TurnAuthorKind;
  readonly text: string;
  /** False when a voice transcript withheld or truncated this turn. */
  readonly contentComplete: boolean;
}

export interface TopicClassificationInput {
  readonly companyId: string;
  readonly subject: AnalyticsSubject;
  readonly taxonomy: TaxonomyVersion;
  /** The rule set that produced the assignment, pinned on the result. */
  readonly rulesVersion: string;
  readonly language: string;
  readonly asOf: string;
  readonly turns: readonly TopicTurnFacts[];
}

export type TopicClassificationState = 'assigned' | 'unknown' | 'ambiguous' | 'insufficient';

export interface TopicClassification {
  readonly companyId: string;
  readonly subject: AnalyticsSubject;
  readonly state: TopicClassificationState;
  /** The single primary driver, present only when `state` is `assigned`. */
  readonly primaryTopicId?: string;
  /** Why nothing was assigned, present for `unknown` and `insufficient`. */
  readonly unknownReason?: TopicUnknownReason;
  /** Candidate topics with the span of the phrase in the reason-for-contact turn. */
  readonly candidates: readonly TopicCandidate[];
  /** Topics matched in later customer turns; never counted in the primary totals. */
  readonly secondaryTopicIds: readonly string[];
  /** The turn the primary driver was read from, when there is one. */
  readonly reasonForContactMessageId?: string;
  readonly evidence: readonly AnalyticsEvidencePointer[];
  readonly taxonomyId: string;
  readonly taxonomyVersion: string;
  readonly taxonomyDigest: string;
  readonly rulesVersion: string;
  readonly asOf: string;
  readonly inputDigest: string;
}

export function classifyTicketTopic(input: TopicClassificationInput): TopicClassification {
  const { subject, taxonomy } = input;
  if (subject.companyId !== input.companyId) throw new TypeError('the subject belongs to another company');
  if (taxonomy.companyId !== input.companyId) {
    throw new TypeError(`taxonomy ${taxonomy.taxonomyId}@${taxonomy.version} belongs to another company`);
  }
  if (taxonomy.status !== 'published') {
    throw new TypeError(`taxonomy ${taxonomy.taxonomyId}@${taxonomy.version} is ${taxonomy.status}, not published`);
  }

  const turns = canonicalTopicTurns(input.turns);
  const base = {
    companyId: input.companyId,
    subject,
    taxonomyId: taxonomy.taxonomyId,
    taxonomyVersion: taxonomy.version,
    taxonomyDigest: taxonomy.definitionDigest,
    rulesVersion: input.rulesVersion,
    asOf: input.asOf,
    inputDigest: domainInputDigest({
      companyId: input.companyId,
      subject,
      taxonomy: {
        taxonomyId: taxonomy.taxonomyId,
        version: taxonomy.version,
        definitionDigest: taxonomy.definitionDigest,
      },
      rulesVersion: input.rulesVersion,
      language: input.language,
      asOf: input.asOf,
      turns: turns.map((turn) => ({
        messageId: turn.messageId,
        sequence: turn.sequence,
        issuedAt: turn.issuedAt,
        author: turn.author,
        contentComplete: turn.contentComplete,
        textFingerprint: textFingerprint(turn.text),
      })),
    }),
  };

  if (!taxonomy.languages.includes(input.language)) {
    return {
      ...base,
      state: 'unknown',
      unknownReason: 'outside_supported_language',
      candidates: [],
      secondaryTopicIds: [],
      evidence: [],
    };
  }

  const customerTurns = turns.filter((turn) => turn.author === 'customer');
  const withMaterial = customerTurns.filter((turn) => normalizeAnalyticsText(turn.text).normalized.length > 0);
  if (withMaterial.length === 0) {
    return {
      ...base,
      state: 'insufficient',
      unknownReason: 'insufficient_material',
      candidates: [],
      secondaryTopicIds: [],
      evidence: [],
    };
  }

  const matched = withMaterial.map((turn) => ({ turn, matches: matchTopicPhrases(taxonomy, turn.text) }));
  const reasonTurn = matched.find((entry) => entry.matches.length > 0);
  if (reasonTurn === undefined) {
    // Nothing matched. A withheld or truncated customer turn could have carried the phrase,
    // including one that kept no text at all, so the absence of a phrase proves nothing:
    // abstain rather than answer `unknown`.
    const incomplete = customerTurns.some((turn) => !turn.contentComplete);
    return {
      ...base,
      state: incomplete ? 'insufficient' : 'unknown',
      unknownReason: incomplete ? 'insufficient_material' : 'no_phrase_matched',
      candidates: [],
      secondaryTopicIds: [],
      evidence: [],
    };
  }

  const candidates = candidatesOf(reasonTurn.matches);
  const topicIds = candidates.map((candidate) => candidate.topicId);
  const secondary = secondaryTopicsOf(matched, reasonTurn.turn.messageId);

  if (topicIds.length > 1) {
    return {
      ...base,
      state: 'ambiguous',
      unknownReason: 'phrase_ambiguity',
      candidates,
      secondaryTopicIds: secondary,
      reasonForContactMessageId: reasonTurn.turn.messageId,
      evidence: [],
    };
  }

  const primaryTopicId = topicIds[0];
  const cited = candidates[0];
  return {
    ...base,
    state: 'assigned',
    primaryTopicId,
    candidates,
    secondaryTopicIds: secondary.filter((topicId) => topicId !== primaryTopicId),
    reasonForContactMessageId: reasonTurn.turn.messageId,
    evidence: [messageCitation(input, reasonTurn.turn, cited.span)],
  };
}

function canonicalTopicTurns(turns: readonly TopicTurnFacts[]): TopicTurnFacts[] {
  const ids = new Set<string>();
  const sequences = new Set<number>();
  for (const turn of turns) {
    if (ids.has(turn.messageId)) throw new TypeError(`turn ${turn.messageId} appears twice`);
    if (sequences.has(turn.sequence)) throw new TypeError(`two turns share rank ${turn.sequence}`);
    ids.add(turn.messageId);
    sequences.add(turn.sequence);
  }
  return [...turns].sort((left, right) => left.sequence - right.sequence);
}

/** A candidate this module built, so the phrase and its span are always present. */
interface SpannedCandidate extends TopicCandidate {
  readonly phrase: string;
  readonly span: { readonly start: number; readonly end: number };
}

/**
 * One candidate per distinct topic, with the span of its own phrase.
 *
 * A customer turn that contains two phrases of one topic — "what is the change fee" also
 * contains "change fee" — is one topic, not two: a candidate names a topic, so the earliest
 * phrase in canonical order stands for it and the span keeps the characters of the stored
 * message. Two distinct topics stay two candidates, which is what makes a turn ambiguous,
 * and the primary topic is the first candidate, so a cap cannot hide it.
 */
function candidatesOf(matches: ReturnType<typeof matchTopicPhrases>): SpannedCandidate[] {
  const byTopic = new Map<string, SpannedCandidate>();
  for (const match of matches) {
    if (byTopic.has(match.topicId)) continue;
    byTopic.set(match.topicId, {
      topicId: match.topicId,
      phrase: match.phrase,
      span: { start: match.start, end: match.end },
    });
  }
  return [...byTopic.values()].slice(0, 20);
}

function secondaryTopicsOf(
  matched: readonly { readonly turn: TopicTurnFacts; readonly matches: ReturnType<typeof matchTopicPhrases> }[],
  reasonMessageId: string,
): string[] {
  const topics = new Set<string>();
  for (const entry of matched) {
    if (entry.turn.messageId === reasonMessageId) continue;
    for (const match of entry.matches) topics.add(match.topicId);
  }
  return [...topics].sort(compareCodepoints);
}

function messageCitation(
  input: TopicClassificationInput,
  turn: TopicTurnFacts,
  span: { readonly start: number; readonly end: number },
): AnalyticsEvidencePointer {
  const caseId = input.subject.kind === 'case' ? input.subject.caseId : undefined;
  const pointer: AnalyticsEvidencePointer = {
    source: 'case_message',
    sourceId: turn.messageId,
    sourceVersion: turn.issuedAt,
    ...(caseId === undefined ? {} : { caseId }),
    messageId: turn.messageId,
    span: { start: span.start, end: span.end, unit: 'utf16' },
  };
  const problem = evidenceScopeIssues(pointer, input.subject, input.companyId)[0];
  if (problem !== undefined) throw new TypeError(problem);
  return pointer;
}

function compareCodepoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
