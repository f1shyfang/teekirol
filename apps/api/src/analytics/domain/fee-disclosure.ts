/**
 * Fee-disclosure evidence for one case.
 *
 * The fixture pattern `fee_disclosure/v1` (`quoted_fee_omitted_before_question`) is an
 * association, not a verdict about a person. One comparable offer needs three things bound
 * to the same case, booking and thread: the in-force quote with its amount and currency, the
 * exact outbound offer the customer saw with its terms complete, and a trusted delivery
 * receipt that precedes the follow-up. A later question can never establish a receipt, so
 * the receipt must be recorded before the turn that asks.
 *
 * The follow-up is the *first* substantive customer turn after the offer became visible,
 * never a later turn that happens to be easier to bind. When that turn is not provably after
 * the receipt — a shared instant, or a turn the receipt follows — the offer is excluded with
 * a reason instead of being read as silence, and a question further down the thread cannot
 * rescue it. The observed interval ends at that turn, the next offer in the thread or the
 * pattern's 24 hours after delivery, whichever comes first; an interval the clock has not
 * finished is excluded, and a withheld or truncated closing turn cannot prove the absence of
 * a question.
 *
 * Every fact is read as of the injected as-of instant: a quote not yet effective, an offer
 * not yet composed, a receipt not yet delivered or a turn not yet issued is invisible, so a
 * later record cannot travel back and make an offer comparable.
 *
 * The controls matter as much as the findings: a delivered offer that shows the fee, an
 * offer the customer never asked about, an offer without a quote and an offer that never
 * left are all recorded with their reason, so a reviewer can check what was *not* counted.
 * Two records that claim the same offer or the same receipt with different content are not
 * resolved by keeping the first: they are set aside for review.
 */
import {
  analyticsEvidencePointerSchema,
  evidenceScopeIssues,
  matchTopicPhrases,
  moneySchema,
  type AnalyticsEvidencePointer,
  type AnalyticsSubject,
  type FeeDisclosurePattern,
  type Money,
  type TaxonomyVersion,
} from '@teekirol/shared-types';

import { domainInputDigest, textFingerprint } from './input-digest.js';

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

/** The fixture quote that was in force for this case, with the revision that cited it. */
export interface FeeQuoteFact {
  readonly quoteId: string;
  readonly caseId: string;
  readonly threadId: string;
  /** The booking the quote was written for, when the quote names one. */
  readonly bookingId?: string;
  readonly money: Money;
  readonly effectiveFrom: string;
  readonly effectiveTo?: string;
  readonly supersededAt?: string;
  /** The quote revision, so a citation binds the terms the customer could see. */
  readonly revision: string;
}

/** What the customer could read on the offer, at the revision that was delivered. */
export interface FeeOfferTerms {
  /** The visible revision at delivery; this is what a finding cites. */
  readonly version: string;
  /** The revision stored now. It may differ and is never cited in place of `version`. */
  readonly currentVersion?: string;
  readonly complete: boolean;
  readonly quotedFee?: { readonly quoteId: string; readonly money: Money };
  /** Digest of the offer body as delivered, when the producer recorded one. */
  readonly contentDigest?: string;
}

export type FeeDelivery =
  | {
      readonly kind: 'delivered';
      readonly receiptId: string;
      readonly deliveredAt: string;
      /** A receipt is usable only when the transport authenticated it. */
      readonly authenticated: boolean;
      readonly revision?: string;
      /** The offer the transport recorded delivering, when it recorded one. */
      readonly offerId?: string;
      readonly threadId?: string;
      /** Digest of the content the transport actually delivered. */
      readonly contentDigest?: string;
      /** The terms revision the transport delivered. */
      readonly termsVersion?: string;
    }
  | { readonly kind: 'sent_only' | 'queued' | 'failed' | 'unknown' };

export interface FeeOfferFact {
  readonly offerId: string;
  readonly caseId: string;
  readonly threadId: string;
  /** The booking the offer changed, when the offer names one. */
  readonly bookingId?: string;
  readonly composedAt: string;
  /** The quote this offer was composed from, when it named one. */
  readonly quoteId?: string;
  readonly terms: FeeOfferTerms;
  readonly delivery: FeeDelivery;
}

export interface FeeCustomerTurnFact {
  readonly messageId: string;
  readonly caseId: string;
  readonly threadId: string;
  /** Canonical rank of `(createdAt, messageId)`, used to break equal instants. */
  readonly sequence: number;
  readonly issuedAt: string;
  /** False for transport duplicates and a proven replay of the same confirmation. */
  readonly substantive: boolean;
  readonly text: string;
  /** False when a voice transcript withheld or truncated this turn. */
  readonly contentComplete: boolean;
}

export interface FeeDisclosureInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly subject: AnalyticsSubject;
  readonly taxonomy: TaxonomyVersion;
  /** The taxonomy topic whose phrases express a question about the fee. */
  readonly feeQuestionTopicId: string;
  readonly pattern: FeeDisclosurePattern;
  readonly quotes: readonly FeeQuoteFact[];
  readonly offers: readonly FeeOfferFact[];
  readonly turns: readonly FeeCustomerTurnFact[];
  readonly asOf: string;
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

export type FeeExclusionReason =
  | 'offer_terms_incomplete'
  | 'no_delivery_proof'
  | 'delivery_before_offer'
  | 'missing_quote'
  | 'follow_up_interval_incomplete'
  | 'follow_up_content_incomplete'
  /** The receipt and the first turn after the offer cannot be ordered. */
  | 'ordering_unproven'
  /** The visible fee or quoted booking disagrees with the quote in force. */
  | 'offer_quote_mismatch'
  /** The receipt names another offer, thread, revision or content. */
  | 'receipt_mismatch'
  /** The same offer id appears twice with different terms or delivery evidence. */
  | 'conflicting_offer_identity'
  /** One receipt is claimed by different offers, or with different content. */
  | 'conflicting_receipt_identity';

export interface FeeComparableOffer {
  readonly offerId: string;
  readonly deliveredAt: string;
  readonly feePresent: boolean;
  readonly followUp: 'fee_question' | 'no_fee_question' | 'none';
  readonly followUpMessageId?: string;
  readonly intervalEndsAt: string;
}

/** The three citations that make one omission finding checkable, and nothing else. */
export interface FeeOmissionTriple {
  readonly offerId: string;
  readonly quoteId: string;
  readonly bookingId?: string;
  readonly amountMinor: number;
  readonly currency: string;
  /** The offer as delivered: original visible terms, never the current revision. */
  readonly offerEvidence: AnalyticsEvidencePointer;
  readonly deliveryEvidence: AnalyticsEvidencePointer;
  readonly followUpEvidence: AnalyticsEvidencePointer;
  readonly deliveredAt: string;
  readonly followUpAt: string;
}

export interface FeeExcludedOffer {
  readonly offerId: string;
  readonly reason: FeeExclusionReason;
  readonly detail: string;
}

export interface FeeDisclosureReduction {
  readonly companyId: string;
  readonly caseId: string;
  readonly patternId: string;
  readonly patternVersion: string;
  readonly reasonCode: string;
  readonly followUpHours: number;
  readonly asOf: string;
  readonly quotes: readonly { readonly quoteId: string; readonly money: Money; readonly revision: string }[];
  readonly comparables: readonly FeeComparableOffer[];
  readonly findings: readonly FeeOmissionTriple[];
  readonly excluded: readonly FeeExcludedOffer[];
  /** True when two records claimed one identity differently; a reviewer must reconcile them. */
  readonly reviewRequired: boolean;
  readonly metric: {
    readonly comparableOffers: number;
    readonly feeQuestionOffers: number;
    readonly omissionFindings: number;
    readonly feePresentOffers: number;
    readonly noFeeQuestionOffers: number;
    /** Findings as a share of comparable offers, or absent when nothing was comparable. */
    readonly omittedSharePp?: number;
  };
  readonly inputDigest: string;
}

// ---------------------------------------------------------------------------
// Reduction
// ---------------------------------------------------------------------------

export function reduceFeeDisclosure(input: FeeDisclosureInput): FeeDisclosureReduction {
  const { pattern, taxonomy } = input;
  if (input.subject.companyId !== input.companyId) throw new TypeError('the subject belongs to another company');
  if (input.subject.kind !== 'case' || input.subject.caseId !== input.caseId) {
    throw new TypeError('fee disclosure is read for one case subject and no other identity');
  }
  if (taxonomy.companyId !== input.companyId) {
    throw new TypeError(`taxonomy ${taxonomy.taxonomyId}@${taxonomy.version} belongs to another company`);
  }
  if (taxonomy.status !== 'published') {
    throw new TypeError(`taxonomy ${taxonomy.taxonomyId}@${taxonomy.version} is ${taxonomy.status}, not published`);
  }
  if (!taxonomy.topics.some((topic) => topic.topicId === input.feeQuestionTopicId)) {
    throw new TypeError(
      `taxonomy ${taxonomy.taxonomyId}@${taxonomy.version} has no topic ${input.feeQuestionTopicId}`,
    );
  }
  if (!(pattern.followUpHours > 0)) throw new TypeError('the follow-up interval must be a positive number of hours');
  const asOf = Date.parse(input.asOf);
  if (!Number.isFinite(asOf)) throw new TypeError('the as-of instant is not an instant');

  // Facts that do not exist yet at the as-of instant cannot be read into an earlier answer.
  const quotes = input.quotes
    .map((quote) => {
      if (quote.caseId !== input.caseId) throw new TypeError(`quote ${quote.quoteId} belongs to another case`);
      return { ...quote, money: moneySchema.parse(quote.money) };
    })
    .filter((quote) => Date.parse(quote.effectiveFrom) <= asOf);
  const turns = canonicalTurns(input.turns, input.caseId).filter((turn) => Date.parse(turn.issuedAt) <= asOf);
  const resolved = canonicalOffers(input.offers, input.caseId, asOf);
  const offers = resolved.offers;
  const receiptConflicts = conflictedReceipts(offers);

  const comparables: FeeComparableOffer[] = [];
  const findings: FeeOmissionTriple[] = [];
  const excluded = new Map<string, FeeExcludedOffer>();
  const exclude = (offerId: string, reason: FeeExclusionReason, detail: string): void => {
    if (!excluded.has(offerId)) excluded.set(offerId, { offerId, reason, detail });
  };
  for (const conflict of resolved.conflicts) exclude(conflict.offerId, conflict.reason, conflict.detail);
  for (const offerId of receiptConflicts) {
    exclude(offerId, 'conflicting_receipt_identity', 'the same receipt is claimed by another offer or with another instant');
  }

  const windowMs = pattern.followUpHours * 60 * 60 * 1000;

  for (const offer of offers) {
    if (excluded.has(offer.offerId)) continue;
    const exclusion = exclusionOf(offer, quotes, asOf);
    if (exclusion !== null) {
      exclude(offer.offerId, exclusion.reason, exclusion.detail);
      continue;
    }
    // `exclusionOf` refuses anything that is not an authenticated delivery of this offer.
    const delivery = offer.delivery as Extract<FeeDelivery, { kind: 'delivered' }>;
    const composedAt = Date.parse(offer.composedAt);
    const deliveredAt = Date.parse(delivery.deliveredAt);
    const nextOfferAt = nextOfferInstant(offers, offer);
    const turnLimit = Math.min(deliveredAt + windowMs, nextOfferAt ?? Number.POSITIVE_INFINITY);

    if (turnLimit <= deliveredAt) {
      exclude(
        offer.offerId,
        'follow_up_interval_incomplete',
        'a newer offer closed the thread before this offer reached the customer, so no interval was observed',
      );
      continue;
    }

    const first = turns.find(
      (turn) =>
        turn.caseId === offer.caseId && turn.threadId === offer.threadId && Date.parse(turn.issuedAt) >= composedAt,
    );

    if (first !== undefined && Date.parse(first.issuedAt) === composedAt) {
      exclude(
        offer.offerId,
        'ordering_unproven',
        `turn ${first.messageId} shares the offer's instant, so it is not provably after the offer`,
      );
      continue;
    }

    let followUp: FeeCustomerTurnFact | undefined;
    if (first !== undefined) {
      const at = Date.parse(first.issuedAt);
      if (at === deliveredAt) {
        exclude(
          offer.offerId,
          'ordering_unproven',
          `turn ${first.messageId} shares the receipt's instant, so delivery before the question is unproven`,
        );
        continue;
      }
      if (at < deliveredAt) {
        exclude(
          offer.offerId,
          'ordering_unproven',
          `turn ${first.messageId} precedes the receipt, so the receipt cannot establish delivery before the first turn`,
        );
        continue;
      }
      if (at < (nextOfferAt ?? Number.POSITIVE_INFINITY) && at <= deliveredAt + windowMs) followUp = first;
    }

    if (followUp === undefined && asOf < turnLimit) {
      exclude(
        offer.offerId,
        'follow_up_interval_incomplete',
        `the follow-up interval ends at ${new Date(turnLimit).toISOString()}, after the as-of instant`,
      );
      continue;
    }

    const feeQuestion = followUp === undefined ? undefined : matchFeeQuestion(taxonomy, input.feeQuestionTopicId, followUp);
    if (followUp !== undefined && !followUp.contentComplete && feeQuestion === undefined) {
      exclude(
        offer.offerId,
        'follow_up_content_incomplete',
        `turn ${followUp.messageId} was withheld or truncated, so the absence of a fee question is unprovable`,
      );
      continue;
    }

    const quote = boundQuote(offer, quotes);
    if (quote === null) {
      // `exclusionOf` already refused this offer; the guard keeps the types honest.
      exclude(offer.offerId, 'missing_quote', 'no in-force quote');
      continue;
    }

    comparables.push({
      offerId: offer.offerId,
      deliveredAt: delivery.deliveredAt,
      feePresent: offer.terms.quotedFee !== undefined,
      followUp: followUp === undefined ? 'none' : feeQuestion === undefined ? 'no_fee_question' : 'fee_question',
      ...(followUp === undefined ? {} : { followUpMessageId: followUp.messageId }),
      intervalEndsAt: followUp === undefined ? new Date(turnLimit).toISOString() : followUp.issuedAt,
    });

    if (offer.terms.quotedFee !== undefined) continue;
    if (followUp === undefined || feeQuestion === undefined) continue;

    findings.push({
      offerId: offer.offerId,
      quoteId: quote.quoteId,
      ...(quote.bookingId === undefined ? {} : { bookingId: quote.bookingId }),
      amountMinor: quote.money.amountMinor,
      currency: quote.money.currency,
      offerEvidence: offerCitation(input, offer),
      deliveryEvidence: deliveryCitation(input, offer, delivery),
      followUpEvidence: turnCitation(input, followUp, feeQuestion),
      deliveredAt: delivery.deliveredAt,
      followUpAt: followUp.issuedAt,
    });
  }

  const feeQuestionOffers = comparables.filter((offer) => offer.followUp === 'fee_question').length;
  const excludedOffers = [...excluded.values()].sort((left, right) =>
    left.offerId < right.offerId ? -1 : left.offerId > right.offerId ? 1 : 0,
  );
  return {
    companyId: input.companyId,
    caseId: input.caseId,
    patternId: pattern.patternId,
    patternVersion: pattern.patternVersion,
    reasonCode: pattern.reasonCode,
    followUpHours: pattern.followUpHours,
    asOf: input.asOf,
    quotes: quotes.map((quote) => ({ quoteId: quote.quoteId, money: quote.money, revision: quote.revision })),
    comparables,
    findings,
    excluded: excludedOffers,
    reviewRequired: excludedOffers.some(
      (offer) => offer.reason === 'conflicting_offer_identity' || offer.reason === 'conflicting_receipt_identity',
    ),
    metric: {
      comparableOffers: comparables.length,
      feeQuestionOffers,
      omissionFindings: findings.length,
      feePresentOffers: comparables.filter((offer) => offer.feePresent).length,
      noFeeQuestionOffers: comparables.length - feeQuestionOffers,
      ...(comparables.length === 0
        ? {}
        : { omittedSharePp: Math.round((findings.length * 1000) / comparables.length) / 10 }),
    },
    inputDigest: domainInputDigest({
      companyId: input.companyId,
      caseId: input.caseId,
      pattern: { ...pattern },
      taxonomy: { taxonomyId: taxonomy.taxonomyId, version: taxonomy.version, digest: taxonomy.definitionDigest },
      feeQuestionTopicId: input.feeQuestionTopicId,
      asOf: input.asOf,
      quotes: quotes.map((quote) => ({
        quoteId: quote.quoteId,
        threadId: quote.threadId,
        bookingId: quote.bookingId,
        amountMinor: quote.money.amountMinor,
        currency: quote.money.currency,
        effectiveFrom: quote.effectiveFrom,
        effectiveTo: quote.effectiveTo,
        supersededAt: quote.supersededAt,
        revision: quote.revision,
      })),
      offers: offers.map((offer) => ({
        offerId: offer.offerId,
        threadId: offer.threadId,
        bookingId: offer.bookingId,
        composedAt: offer.composedAt,
        quoteId: offer.quoteId,
        terms: {
          version: offer.terms.version,
          currentVersion: offer.terms.currentVersion,
          complete: offer.terms.complete,
          contentDigest: offer.terms.contentDigest,
          quotedFee:
            offer.terms.quotedFee === undefined
              ? undefined
              : {
                  quoteId: offer.terms.quotedFee.quoteId,
                  amountMinor: offer.terms.quotedFee.money.amountMinor,
                  currency: offer.terms.quotedFee.money.currency,
                },
        },
        delivery: offer.delivery,
      })),
      turns: turns.map((turn) => ({
        messageId: turn.messageId,
        threadId: turn.threadId,
        sequence: turn.sequence,
        issuedAt: turn.issuedAt,
        substantive: turn.substantive,
        contentComplete: turn.contentComplete,
        textFingerprint: textFingerprint(turn.text),
      })),
    }),
  };
}

/** What one offer record says, so two records for one id can be compared as a whole. */
function offerIdentity(offer: FeeOfferFact): string {
  const delivery = offer.delivery;
  return JSON.stringify([
    offer.caseId,
    offer.threadId,
    offer.bookingId ?? '',
    offer.composedAt,
    offer.quoteId ?? '',
    offer.terms.version,
    offer.terms.currentVersion ?? '',
    offer.terms.complete,
    offer.terms.contentDigest ?? '',
    offer.terms.quotedFee === undefined
      ? ''
      : [offer.terms.quotedFee.quoteId, offer.terms.quotedFee.money.amountMinor, offer.terms.quotedFee.money.currency],
    delivery.kind,
    delivery.kind === 'delivered'
      ? [
          delivery.receiptId,
          delivery.deliveredAt,
          delivery.authenticated,
          delivery.revision ?? '',
          delivery.offerId ?? '',
          delivery.threadId ?? '',
          delivery.contentDigest ?? '',
          delivery.termsVersion ?? '',
        ]
      : '',
  ]);
}

/**
 * One offer per id, in canonical order.
 *
 * A replayed receipt or a re-read row adds no second offer. Two records for one id that do
 * not agree — different terms, instants or delivery evidence — are set aside for review
 * instead of the first one winning.
 */
function canonicalOffers(
  offers: readonly FeeOfferFact[],
  caseId: string,
  asOf: number,
): { readonly offers: FeeOfferFact[]; readonly conflicts: readonly FeeExcludedOffer[] } {
  const groups = new Map<string, FeeOfferFact[]>();
  for (const offer of offers) {
    if (offer.caseId !== caseId) throw new TypeError(`offer ${offer.offerId} belongs to another case`);
    if (asOf < Date.parse(offer.composedAt)) continue;
    groups.set(offer.offerId, [...(groups.get(offer.offerId) ?? []), offer]);
  }
  const kept: FeeOfferFact[] = [];
  const conflicts: FeeExcludedOffer[] = [];
  for (const [offerId, group] of groups) {
    if (new Set(group.map(offerIdentity)).size > 1) {
      conflicts.push({
        offerId,
        reason: 'conflicting_offer_identity',
        detail: 'the same offer id appears twice with different terms or delivery evidence',
      });
      continue;
    }
    kept.push(group[0] as FeeOfferFact);
  }
  kept.sort(
    (left, right) =>
      Date.parse(left.composedAt) - Date.parse(right.composedAt) ||
      (left.offerId < right.offerId ? -1 : left.offerId > right.offerId ? 1 : 0),
  );
  return { offers: kept, conflicts };
}

/**
 * Offers whose delivery receipt is not unique to them.
 *
 * A receipt delivers one message; the same receipt id claimed by another offer, or with
 * another instant or content, is two facts that cannot both be right.
 */
function conflictedReceipts(offers: readonly FeeOfferFact[]): ReadonlySet<string> {
  const claims = new Map<string, Map<string, string>>();
  for (const offer of offers) {
    const delivery = offer.delivery;
    if (delivery.kind !== 'delivered') continue;
    const key = JSON.stringify([delivery.offerId ?? offer.offerId, delivery.deliveredAt, delivery.authenticated]);
    const byClaim = claims.get(delivery.receiptId) ?? new Map<string, string>();
    byClaim.set(key, offer.offerId);
    claims.set(delivery.receiptId, byClaim);
  }
  const conflicted = new Set<string>();
  for (const byClaim of claims.values()) {
    if (byClaim.size === 1) continue;
    for (const offerId of byClaim.values()) conflicted.add(offerId);
  }
  return conflicted;
}

function canonicalTurns(turns: readonly FeeCustomerTurnFact[], caseId: string): FeeCustomerTurnFact[] {
  const ids = new Set<string>();
  for (const turn of turns) {
    if (turn.caseId !== caseId) throw new TypeError(`turn ${turn.messageId} belongs to another case`);
    if (ids.has(turn.messageId)) throw new TypeError(`turn ${turn.messageId} appears twice`);
    ids.add(turn.messageId);
  }
  return [...turns]
    .filter((turn) => turn.substantive)
    .sort(
      (left, right) => Date.parse(left.issuedAt) - Date.parse(right.issuedAt) || left.sequence - right.sequence,
    );
}

function exclusionOf(
  offer: FeeOfferFact,
  quotes: readonly FeeQuoteFact[],
  asOf: number,
): { readonly reason: FeeExclusionReason; readonly detail: string } | null {
  if (!offer.terms.complete) {
    return { reason: 'offer_terms_incomplete', detail: 'the delivered offer did not carry complete visible terms' };
  }
  const delivery = offer.delivery;
  if (delivery.kind !== 'delivered') {
    return { reason: 'no_delivery_proof', detail: `the offer was ${delivery.kind}` };
  }
  if (!delivery.authenticated) {
    return { reason: 'no_delivery_proof', detail: 'the delivery receipt was not authenticated' };
  }
  if (Date.parse(delivery.deliveredAt) > asOf) {
    return {
      reason: 'no_delivery_proof',
      detail: 'the receipt is later than the as-of instant, so the offer had not reached the customer',
    };
  }
  if (Date.parse(delivery.deliveredAt) < Date.parse(offer.composedAt)) {
    return { reason: 'delivery_before_offer', detail: 'the receipt precedes the offer it claims to deliver' };
  }
  const receiptProblem = receiptMismatch(offer, delivery);
  if (receiptProblem !== null) return { reason: 'receipt_mismatch', detail: receiptProblem };

  const quote = boundQuote(offer, quotes);
  if (quote === null) {
    return {
      reason: 'missing_quote',
      detail: 'no quote for this case, booking and thread was in force when the offer was composed',
    };
  }
  const termsProblem = termsMismatch(offer, quote);
  if (termsProblem !== null) return { reason: 'offer_quote_mismatch', detail: termsProblem };
  return null;
}

/** The receipt must prove it delivered *this* offer, in this thread, with this content. */
function receiptMismatch(
  offer: FeeOfferFact,
  delivery: Extract<FeeDelivery, { kind: 'delivered' }>,
): string | null {
  if (delivery.offerId !== undefined && delivery.offerId !== offer.offerId) {
    return 'the receipt names a different offer';
  }
  if (delivery.threadId !== undefined && delivery.threadId !== offer.threadId) {
    return 'the receipt belongs to another thread';
  }
  if (delivery.termsVersion !== undefined && delivery.termsVersion !== offer.terms.version) {
    return 'the receipt delivered a different terms revision';
  }
  if (
    delivery.contentDigest !== undefined &&
    offer.terms.contentDigest !== undefined &&
    delivery.contentDigest !== offer.terms.contentDigest
  ) {
    return 'the receipt delivered different content from the offer as stored';
  }
  return null;
}

/**
 * The visible offer must match the quote it claims, field by field.
 *
 * An amount and currency that happen to agree are not a binding on their own: the quote id,
 * the booking and the visible fee all have to be the ones the quote records.
 */
function termsMismatch(offer: FeeOfferFact, quote: FeeQuoteFact): string | null {
  if (offer.bookingId !== undefined && quote.bookingId !== undefined && offer.bookingId !== quote.bookingId) {
    return 'the offer names a different booking from the quote';
  }
  const visible = offer.terms.quotedFee;
  if (visible === undefined) return null;
  if (visible.quoteId !== quote.quoteId) return 'the visible fee cites a different quote';
  if (visible.money.amountMinor !== quote.money.amountMinor || visible.money.currency !== quote.money.currency) {
    return 'the visible fee is not the quoted amount and currency';
  }
  return null;
}

/** The quote in force when the offer was composed, in this case and thread, or null. */
function boundQuote(offer: FeeOfferFact, quotes: readonly FeeQuoteFact[]): FeeQuoteFact | null {
  if (offer.quoteId === undefined) return null;
  const composedAt = Date.parse(offer.composedAt);
  return (
    quotes.find(
      (quote) =>
        quote.quoteId === offer.quoteId &&
        quote.caseId === offer.caseId &&
        quote.threadId === offer.threadId &&
        Date.parse(quote.effectiveFrom) <= composedAt &&
        (quote.effectiveTo === undefined || composedAt < Date.parse(quote.effectiveTo)) &&
        (quote.supersededAt === undefined || composedAt < Date.parse(quote.supersededAt)),
    ) ?? null
  );
}

function nextOfferInstant(offers: readonly FeeOfferFact[], offer: FeeOfferFact): number | undefined {
  const instants = offers
    .filter(
      (other) =>
        other.offerId !== offer.offerId &&
        other.caseId === offer.caseId &&
        other.threadId === offer.threadId &&
        Date.parse(other.composedAt) > Date.parse(offer.composedAt),
    )
    .map((other) => Date.parse(other.composedAt))
    .sort((left, right) => left - right);
  return instants[0];
}

function matchFeeQuestion(
  taxonomy: TaxonomyVersion,
  feeQuestionTopicId: string,
  turn: FeeCustomerTurnFact,
): { readonly start: number; readonly end: number } | undefined {
  const match = matchTopicPhrases(taxonomy, turn.text).find((entry) => entry.topicId === feeQuestionTopicId);
  return match === undefined ? undefined : { start: match.start, end: match.end };
}

function offerCitation(input: FeeDisclosureInput, offer: FeeOfferFact): AnalyticsEvidencePointer {
  const quote = boundQuote(offer, input.quotes);
  const pointer = analyticsEvidencePointerSchema.parse({
    source: 'fixture_offer',
    sourceId: offer.offerId,
    // The revision the customer saw, never `currentVersion`.
    sourceVersion: offer.terms.version,
    caseId: input.caseId,
    structured: {
      quoteId: quote?.quoteId ?? '',
      amountMinor: quote?.money.amountMinor ?? 0,
      currency: quote?.money.currency ?? '',
      quotedFeeVisible: offer.terms.quotedFee !== undefined,
      termsVersion: offer.terms.version,
      threadId: offer.threadId,
    },
  });
  const problem = evidenceScopeIssues(pointer, input.subject, input.companyId)[0];
  if (problem !== undefined) throw new TypeError(problem);
  return pointer;
}

function deliveryCitation(
  input: FeeDisclosureInput,
  offer: FeeOfferFact,
  delivery: Extract<FeeDelivery, { kind: 'delivered' }>,
): AnalyticsEvidencePointer {
  const pointer = analyticsEvidencePointerSchema.parse({
    source: 'outreach_delivery',
    sourceId: delivery.receiptId,
    sourceVersion: delivery.revision ?? delivery.deliveredAt,
    caseId: input.caseId,
    structured: {
      deliveredAt: delivery.deliveredAt,
      authenticated: delivery.authenticated,
      offerId: delivery.offerId ?? offer.offerId,
      threadId: offer.threadId,
    },
  });
  const problem = evidenceScopeIssues(pointer, input.subject, input.companyId)[0];
  if (problem !== undefined) throw new TypeError(problem);
  return pointer;
}

function turnCitation(
  input: FeeDisclosureInput,
  turn: FeeCustomerTurnFact,
  span: { readonly start: number; readonly end: number },
): AnalyticsEvidencePointer {
  const pointer = analyticsEvidencePointerSchema.parse({
    source: 'case_message',
    sourceId: turn.messageId,
    sourceVersion: turn.issuedAt,
    caseId: input.caseId,
    messageId: turn.messageId,
    span: { start: span.start, end: span.end, unit: 'utf16' },
  });
  const problem = evidenceScopeIssues(pointer, input.subject, input.companyId)[0];
  if (problem !== undefined) throw new TypeError(problem);
  return pointer;
}
