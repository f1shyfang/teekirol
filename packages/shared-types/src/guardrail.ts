import { z } from 'zod';

import {
  actionKindSchema,
  channelAddressSchema,
  channelSchema,
  digestSchema,
  moneySchema,
  timestampSchema,
  uuidSchema,
} from './primitives.js';
import { contractVersionSchema } from './version.js';

/**
 * Additive guardrail contracts.
 *
 * These documents describe the platform guard rather than a company business decision.
 * The existing `PolicyDecisionRecord` keeps deciding whether an action is allowed; a guard
 * decision records what the *platform* did with one logical candidate at one stage:
 * admit it unchanged, admit only the sanitized projection, or refuse the attempt.
 *
 * The shapes are deliberately narrow. A guard decision carries only bounded typed fields
 * and internal references: no message text, address, detector span, original value, free
 * text explanation or unkeyed content hash. Sanitized content lives in the restricted
 * inbox/outbox records instead, bound by a keyed digest.
 *
 * `CODE_CEILINGS` and the default PII handling are provisional synthetic fixture settings.
 * They need pilot-owner review before any nonfixture use; the values are code constants so
 * an environment or database change cannot relax them.
 */

/** Version of this additive guard contract family. */
export const GUARD_SCHEMA_VERSION = 1;

/**
 * The deterministic guard ruleset this build implements. Part of every decision.
 *
 * It is bumped whenever the identifier a decision is recorded under changes derivation, so the
 * release is the discriminator between rows that carry a content-free identifier and rows the
 * earlier web projection path derived from text. `guard.rules.1` rows are read additively but
 * are never written by this build, which is what lets the identifier remediation select the
 * historical rows once and only once.
 */
export const GUARD_RULESET_RELEASE = 'guard.rules.2';

/**
 * Releases written before every identifier was content-free.
 *
 * A row carrying one of these is a candidate for the outward identifier alias: its logical
 * request — and through it its decision identifier — may have been derived from text. No current
 * writer emits them, so a repeat of the remediation cannot reach a newly recorded row.
 */
export const LEGACY_GUARD_RULESET_RELEASES = ['guard.rules.1'] as const;

export type GuardRulesetRelease =
  | typeof GUARD_RULESET_RELEASE
  | (typeof LEGACY_GUARD_RULESET_RELEASES)[number];

/**
 * Accept either this build's release or a release written before content-free identifiers.
 *
 * The parser is additive on purpose: a stored historical decision must still parse, otherwise a
 * reader could not project its outward alias at all.
 */
const RULESET_RELEASES = [GUARD_RULESET_RELEASE, ...LEGACY_GUARD_RULESET_RELEASES] as const;

export const guardRulesetReleaseSchema = z.enum(RULESET_RELEASES);

/** The deterministic local detector release this build implements. */
export const GUARD_DETECTOR_RELEASE = 'detectors.v1';
export type GuardDetectorRelease = typeof GUARD_DETECTOR_RELEASE;

/** The revision recorded when a company has published no settings at all. */
export const GUARD_DEFAULT_SETTINGS_REVISION = 0;

/** Review status of the code ceilings and defaults below. */
export const GUARD_CEILING_REVIEW_STATUS = 'provisional_fixture_pending_owner_review';

/**
 * Immutable platform ceilings.
 *
 * Message body and subject caps are UTF-16 code units. The callback envelope is
 * uncompressed bytes. SMS is encoded segments of one complete logical message. Booking is
 * AUD minor units per `booking.update` change fee. Challenge attempts and lifetime are per
 * issued challenge, from the server's issue instant.
 */
export const CODE_CEILINGS = Object.freeze({
  messageBodyCodeUnits: 8_000,
  emailSubjectCodeUnits: 180,
  callbackEnvelopeBytes: 262_144,
  smsSegments: 6,
  bookingChangeFeeMinor: 5_000,
  challengeAttempts: 3,
  challengeLifetimeSeconds: 900,
  /** Currency the booking ceiling is stated in; no conversion is performed. */
  bookingCurrency: 'AUD',
});

/**
 * The stage of one logical candidate a decision is recorded at.
 *
 * `verification_reserve` takes a numbered challenge slot, `verification_settle` records the
 * typed result of that slot, and `verification_refuse` records a submission refused before a
 * slot was taken. Their logical request is the opaque verification id and their evaluation
 * sequence is the reserved attempt number, so one slot has at most one decision per stage.
 */
export const guardStageSchema = z.enum([
  'intake',
  'preparation',
  'effect_claim',
  'legacy_projection',
  'verification_reserve',
  'verification_settle',
  'verification_refuse',
]);
export type GuardStage = z.infer<typeof guardStageSchema>;

export const guardDirectionSchema = z.enum(['inbound', 'outbound']);
export type GuardDirection = z.infer<typeof guardDirectionSchema>;

/** What the guard permits. It never asserts that a provider received anything. */
export const guardOutcomeSchema = z.enum(['allow', 'redact', 'block']);
export type GuardOutcome = z.infer<typeof guardOutcomeSchema>;

/** Trusted actor kinds. Free-text roles are never part of a decision. */
export const guardActorKindSchema = z.enum([
  'customer',
  'operator',
  'automation',
  'provider',
  'service',
  'system',
]);
export type GuardActorKind = z.infer<typeof guardActorKindSchema>;

/**
 * Stable, bounded reason and rule registry.
 *
 * Every code is a typed outcome a consumer can branch on. Adding a code is a contract
 * change; reusing one for a different meaning is not allowed.
 */
export const guardReasonCodeSchema = z.enum([
  'allowed',
  'guard_scope_missing',
  'guard_settings_unavailable',
  'guard_decision_unavailable',
  'guard_key_missing',
  'replay_conflict',
  /**
   * A valid new message arrived while the conversation's single unresolved turn was occupied by
   * another admitted message. Nothing was admitted, claimed or queued for it, so the message id
   * stays available for fresh input once the slot is free.
   */
  'turn_pending',
  'body_too_large',
  'subject_too_large',
  'sms_segments_exceeded',
  'callback_envelope_too_large',
  'malformed_unicode',
  'unsupported_encoding',
  /** Authenticated, scoped submission whose untrusted shape was not the expected one. */
  'invalid_request_shape',
  /** Authenticated, scoped submission that carried no text at all. */
  'empty_text',
  /** A detector hit its internal span cap; the candidate is refused rather than partly masked. */
  'detector_saturated',
  'attachment_unsupported',
  'payment_credential',
  'verification_secret',
  'pii_email',
  'pii_phone',
  'pii_postal_address',
  'pii_person_name',
  'content_only_placeholders',
  'protected_term_masked',
  'redaction_changed_meaning',
  'quote_missing',
  'quote_not_authoritative',
  'quote_unavailable',
  'quote_expired',
  'quote_fee_mismatch',
  'quote_slot_mismatch',
  'quote_booking_mismatch',
  'currency_not_supported',
  'fee_not_integer',
  'fee_negative',
  'fee_above_ceiling',
  'action_not_supported',
  'challenge_expired',
  'challenge_attempts_exhausted',
  'challenge_not_pending',
  'challenge_ceiling_invalid',
  /** A numbered challenge slot was taken before the provider was asked anything. */
  'challenge_reserved',
  /** The provider reported a definitive wrong answer for the reserved slot. */
  'challenge_mismatched',
  /** The provider reported no usable verdict; the slot stays spent and grants nothing. */
  'challenge_unknown',
  'consent_missing',
  'messaging_window_closed',
  'verification_required',
  'authority_missing',
  'routing_material_missing',
  'template_unapproved',
  'legacy_unchecked',
  'fallback_refused',
  /**
   * The business dispatch gate refused the effect. One code per coarse business reason, so a
   * reader of the ledger never has to infer which rule stopped the claim from free text. The
   * business decision and its approval stay their own records; these only say which gate rule
   * the dispatch was refused on.
   */
  'dispatch_policy_denied',
  'dispatch_approval_missing',
  'dispatch_scope_mismatch',
  'dispatch_ownership_handoff',
  'dispatch_verification_expired',
  'dispatch_confirmation_stale',
  'dispatch_terminal_operation',
  'dispatch_reconciliation_required',
  /** The recorded decision named a policy or version that is no longer in force. */
  'dispatch_policy_superseded',
  /** No policy is in force for the action, so there is nothing to dispatch under. */
  'dispatch_policy_unavailable',
  /** The connector now offers weaker guarantees than the prepared operation was recorded with. */
  'dispatch_connector_weakened',
]);
export type GuardReasonCode = z.infer<typeof guardReasonCodeSchema>;

/** PII classes the settings administrator may configure. */
export const guardPiiClassSchema = z.enum(['email', 'phone', 'postal_address', 'person_name']);
export type GuardPiiClass = z.infer<typeof guardPiiClassSchema>;

/**
 * A configurable class may be redacted or blocked, never admitted. Block wins over redact.
 * Payment credentials and verification secrets are not configurable at all.
 */
export const guardPiiHandlingSchema = z.enum(['redact', 'block']);
export type GuardPiiHandling = z.infer<typeof guardPiiHandlingSchema>;

/** The units a bounded rule counter can be expressed in. */
export const guardUnitSchema = z.enum([
  'utf16_units',
  'bytes',
  'segments',
  'minor_units',
  'attempts',
  'seconds',
]);
export type GuardUnit = z.infer<typeof guardUnitSchema>;

/** A bounded per-class match count; never the matched text or its length. */
export const guardMatchCountSchema = z
  .object({
    piiClass: guardPiiClassSchema,
    count: z.number().int().min(0).max(1_000),
  })
  .strict();
export type GuardMatchCount = z.infer<typeof guardMatchCountSchema>;

/** The rule unit that was checked, with the bounded value and the effective ceiling. */
export const guardRuleUnitSchema = z
  .object({
    unit: guardUnitSchema,
    checked: z.number().int().min(0).max(1_000_000),
    // A tenant may set a booking fee limit of zero, which is a real ceiling and not "unset".
    ceiling: z.number().int().min(0).max(1_000_000),
  })
  .strict();
export type GuardRuleUnit = z.infer<typeof guardRuleUnitSchema>;

/**
 * One append-only platform guard decision.
 *
 * `evaluationSequence` increments per `(companyId, logicalRequestId, stage)`. The same
 * sequence with the same `decisionId` is an equal replay; a different decision at the same
 * sequence is a conflicting reuse and never replaces the original.
 */
export const guardDecisionSchema = z
  .object({
    contractVersion: contractVersionSchema,
    schemaVersion: z.literal(GUARD_SCHEMA_VERSION),
    decisionId: uuidSchema,
    companyId: uuidSchema,
    logicalRequestId: uuidSchema,
    evaluationSequence: z.number().int().min(1).max(1_000_000),
    stage: guardStageSchema,
    direction: guardDirectionSchema.optional(),
    action: actionKindSchema.optional(),
    channel: channelSchema.optional(),
    actor: z
      .object({
        kind: guardActorKindSchema,
        actorId: uuidSchema.optional(),
      })
      .strict(),
    caseId: uuidSchema.optional(),
    messageId: uuidSchema.optional(),
    proposalId: uuidSchema.optional(),
    operationId: uuidSchema.optional(),
    previousDecisionId: uuidSchema.optional(),
    settingsRevision: z.number().int().min(0).max(1_000_000),
    rulesetRelease: guardRulesetReleaseSchema,
    detectorRelease: z.literal(GUARD_DETECTOR_RELEASE).optional(),
    businessDecisionId: uuidSchema.optional(),
    outcome: guardOutcomeSchema,
    winningRule: guardReasonCodeSchema.optional(),
    reasonCodes: z.array(guardReasonCodeSchema).max(20),
    checkedRules: z.array(guardReasonCodeSchema).max(40),
    matchCounts: z.array(guardMatchCountSchema).max(8),
    ruleUnit: guardRuleUnitSchema.optional(),
    occurredAt: timestampSchema,
  })
  .strict();

export type GuardDecision = z.infer<typeof guardDecisionSchema>;

/** The limits a published settings revision may tighten. Absent means inherit the code ceiling. */
export const guardSettingsLimitsSchema = z
  .object({
    messageBodyCodeUnits: z.number().int().min(1).max(CODE_CEILINGS.messageBodyCodeUnits).optional(),
    emailSubjectCodeUnits: z.number().int().min(1).max(CODE_CEILINGS.emailSubjectCodeUnits).optional(),
    callbackEnvelopeBytes: z.number().int().min(1).max(CODE_CEILINGS.callbackEnvelopeBytes).optional(),
    smsSegments: z.number().int().min(1).max(CODE_CEILINGS.smsSegments).optional(),
    challengeAttempts: z.number().int().min(1).max(CODE_CEILINGS.challengeAttempts).optional(),
    challengeLifetimeSeconds: z.number().int().min(1).max(CODE_CEILINGS.challengeLifetimeSeconds).optional(),
  })
  .strict();

export type GuardSettingsLimits = z.infer<typeof guardSettingsLimitsSchema>;

export const guardPiiRuleSchema = z
  .object({
    piiClass: guardPiiClassSchema,
    direction: guardDirectionSchema,
    handling: guardPiiHandlingSchema,
  })
  .strict();

export type GuardPiiRule = z.infer<typeof guardPiiRuleSchema>;

/**
 * One immutable, company-scoped settings revision.
 *
 * Publication is a compare-and-swap on the active revision (`previousRevision`), recorded
 * with the publishing actor and database time. A rollback is a further validated revision,
 * never an edit or delete.
 */
export const guardSettingsRevisionSchema = z
  .object({
    contractVersion: contractVersionSchema,
    companyId: uuidSchema,
    revision: z.number().int().min(1).max(1_000_000),
    publishedAt: timestampSchema,
    publishedBy: z
      .object({
        kind: z.enum(['operator', 'system']),
        actorId: uuidSchema.optional(),
      })
      .strict(),
    previousRevision: z.number().int().min(1).max(1_000_000).nullable(),
    limits: guardSettingsLimitsSchema,
    pii: z.array(guardPiiRuleSchema).min(1).max(16),
    detectorRelease: z.literal(GUARD_DETECTOR_RELEASE),
  })
  .strict();

export type GuardSettingsRevision = z.infer<typeof guardSettingsRevisionSchema>;

/**
 * The fixed placeholders a redaction may leave behind. They are independent of the
 * original value, so the replacement cannot be reversed by comparison.
 */
export const GUARD_PLACEHOLDERS: Readonly<Record<GuardPiiClass, string>> = Object.freeze({
  email: '[email]',
  phone: '[phone]',
  postal_address: '[postal_address]',
  person_name: '[name]',
});

/** Placeholder used when one union of overlapping spans covers more than one class. */
export const GUARD_MIXED_PLACEHOLDER = '[redacted]';

/**
 * The approved template a rendered send belongs to.
 *
 * A channel that can only deliver an approved template renders it before the decision, so the
 * identity and the revision of the template are part of what was decided. They are stored
 * with the sanitized projection and handed back with the claim, so the transport sends the
 * approved rendering instead of whatever template the caller names on a later attempt.
 */
export const guardTemplateRefSchema = z
  .object({
    templateId: z.string().min(1).max(160),
    /** The template revision, when the catalogue versions its renderings. */
    version: z.string().min(1).max(64).optional(),
  })
  .strict();

export type GuardTemplateRef = z.infer<typeof guardTemplateRefSchema>;

/**
 * One other value a message delivers, decided with its body.
 *
 * `exact` marks a reference, a template identity or a grounded fact: those are published
 * exactly as decided or refused outright, because a masked value would assert something else.
 */
export const guardProjectedFieldSchema = z
  .object({
    key: z.string().min(1).max(64),
    text: z.string().max(CODE_CEILINGS.messageBodyCodeUnits),
    exact: z.boolean(),
  })
  .strict();

export type GuardProjectedField = z.infer<typeof guardProjectedFieldSchema>;

/** The sanitized fields a guarded projection may carry. */
export const guardSanitizedFieldsSchema = z
  .object({
    text: z.string().max(CODE_CEILINGS.messageBodyCodeUnits),
    subject: z.string().max(CODE_CEILINGS.emailSubjectCodeUnits).optional(),
    segments: z.number().int().min(1).max(CODE_CEILINGS.smsSegments).optional(),
    template: guardTemplateRefSchema.optional(),
    /**
     * The decided value of every other field the message delivers, keyed by its stable name
     * within the reply, for example `resolutionClaim.summary` or `content.templateId`.
     *
     * They are stored and bound with the admitted projection, so a transport sends the value
     * the decision took rather than resolving the field again, and a changed value is a new
     * decision instead of a silent substitution behind an admitted body.
     */
    values: z
      .record(z.string().min(1).max(64), z.string().max(CODE_CEILINGS.messageBodyCodeUnits))
      .refine((values) => Object.keys(values).length <= 8, {
        message: 'a projection carries at most eight decided field values',
      })
      .optional(),
  })
  .strict();

export type GuardSanitizedFields = z.infer<typeof guardSanitizedFieldsSchema>;

/**
 * Consent facts a delivery asserts, as the delivery states them.
 *
 * The status alone is not the authority. A granted consent is only usable when it has the
 * internal evidence reference *and* the instant the consent was captured, so the same three
 * fields that authorize a later customer action are the ones bound here and handed back to a
 * retry. The instant is the one the evidence carries: a callback's own receipt time is never
 * substituted for it, because a retried delivery arrives later and must still describe the
 * consent that was given.
 */
export const guardInboundConsentFactsSchema = z
  .object({
    status: z.enum(['granted', 'withheld', 'not_requested']),
    consentId: uuidSchema.optional(),
    /** When the evidence says the consent was captured, never when a callback arrived. */
    capturedAt: timestampSchema.optional(),
  })
  .strict();

export type GuardInboundConsentFacts = z.infer<typeof guardInboundConsentFactsSchema>;

/**
 * A structurally valid RFC 5322 Message-ID, bounded to what a mailbox-scoped parser accepts.
 *
 * The bounds are the measured ones the mail adapter parses against — at most 128 characters
 * before the `@` and 255 after it, no angle bracket, `@`, whitespace or control character
 * inside — so 385 characters is the longest identifier any channel can present. Keeping the
 * contract and the parser in agreement is what lets the storage envelope below be sized from
 * the shape instead of hoping a longer string never arrives.
 */
export const guardMessageIdSchema = z
  .string()
  .regex(/^<[^<>\s@\u0000-\u001f]{1,128}@[^<>\s@\u0000-\u001f]{1,255}>$/);

export type GuardMessageId = z.infer<typeof guardMessageIdSchema>;

/**
 * The stable delivery facts an authenticated inbound callback establishes.
 *
 * An adapter that builds downstream metadata out of the callback it is handling — the
 * customer's address on the message, the route it arrived on, the content types it declares,
 * the consent it asserts, the threading references it carries — is describing *which delivery*
 * it is, not what was said. Those facts are bound with the intake decision, kept in the
 * restricted checkpoint, and handed back to a retry, so the second attempt acts on the routing
 * the first attempt was admitted for instead of a fresh copy of the callback.
 *
 * Nothing content-bearing belongs here: no body, no subject, no attachment body, no proof, no
 * verification answer, no callback secret, and no receipt or retry instant. A public,
 * content-independent identifier is not a fact of the delivery either, so it cannot be bound
 * here to prove that two attempts are the same one.
 *
 * The whole document is bounded so it fits the restricted checkpoint column it is stored in:
 * a 320-character sender, four 320-character route entries, eight 64-character content types, a
 * consent record of three short members and ten 385-character Message-IDs are 6,035 characters of
 * value, so at most 12,070 bytes even when every one of them needs JSON escaping. The column's own
 * limit is sized from that, which is what keeps a permitted delivery from failing on write.
 */
export const guardInboundDeliveryFactsSchema = z
  .object({
    /** The trusted sender the authenticated transport establishes: never derived from text. */
    sender: channelAddressSchema.optional(),
    /** The declared route: the provisioned endpoint address the item was addressed to. */
    route: z.array(z.string().min(1).max(320)).max(4).optional(),
    /**
     * The authenticated provider call this voice delivery belongs to, when the surface binds one.
     * Restricted trusted voice routing material, never customer content: it is compared to keep a
     * stored admission from being applied under another call, and is never written to a decision,
     * an audit event, a detector input or a model context.
     */
    callId: z
      .string()
      .regex(/^[A-Za-z0-9_.:-]{6,200}$/)
      .optional(),
    /** Content types the callback declared; the bodies are never fetched. */
    attachments: z.array(z.string().min(1).max(64)).max(8).optional(),
    /** Consent the delivery asserts, used when a later customer action depends on it. */
    consent: guardInboundConsentFactsSchema.optional(),
    /**
     * The Message-ID this item replies to, when the callback carries one. It is a distinct fact
     * from the chain below: a delivery that names no reply target has none, and a reference must
     * never be read back as one.
     */
    inReplyTo: guardMessageIdSchema.optional(),
    /**
     * Structurally checked correlation references the callback carries, for example threading
     * Message-IDs already checked against the receiving mailbox's own domain, in the order the
     * callback listed them. Evidence only: a reference never links a case and never authorizes
     * an action.
     */
    references: z.array(guardMessageIdSchema).max(10).optional(),
  })
  .strict();

export type GuardInboundDeliveryFacts = z.infer<typeof guardInboundDeliveryFactsSchema>;

/**
 * The provisioned route one outbound voice reply is spoken on.
 *
 * A spoken reply is delivered into exactly one call on exactly one provisioned number. Both are
 * provider routing material, not customer content: they are bound with the send intent in the
 * restricted outbox record, handed back with the won claim, and never written to a decision, an
 * audit event, a detector input or a model context. A reply whose claim carries no route, or a
 * route for another call or another number, is not spoken at all.
 */
export const guardVoiceProviderRoutingSchema = z
  .object({
    channel: z.literal('voice'),
    /** The provisioned number the call was dialled on, in E.164. */
    serviceNumber: z.string().regex(/^\+[1-9][0-9]{7,14}$/),
    /** The authenticated provider call the reply is spoken into. Opaque, bounded, log-safe. */
    callId: z.string().regex(/^[A-Za-z0-9_.:-]{6,200}$/),
    /**
     * The verified case and verification this call was linked to, when the reply is spoken for
     * one.
     *
     * The pair travels beside the call and number so the route a transport dispatches is the
     * exact authority the decision was taken under: a reply for one case can never be spoken on
     * a call whose verified link is another case, or on a call that has no link at all. It is
     * restricted routing material like the rest of the route — never part of a decision, an
     * audit document or a detector input.
     *
     * It is optional and paired: a route written before this member existed, or a fixed
     * pre-case prompt spoken before any link, carries none and keeps exactly the document and
     * keyed digest it had.
     */
    authority: z
      .object({
        caseId: uuidSchema,
        verificationId: uuidSchema,
      })
      .strict()
      .optional(),
  })
  .strict();

export type GuardVoiceProviderRouting = z.infer<typeof guardVoiceProviderRoutingSchema>;

/** The bounded mailbox address shape a provider routing record carries, already normalised. */
const PROVIDER_SMTP_FROM_PATTERN =
  /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

/**
 * The provider routing one outbound email reply is dispatched with.
 *
 * It is the exact SMTP `From` the mailbox directory authorised for this company plus the exact
 * reply target and reference chain the transport will render, and nothing else. The threading
 * values are the ones already resolved against this case's own sent messages, so they are a
 * routing decision the decision covers rather than caller text. Like the voice shape it is
 * restricted: stored with the intent, compared by the keyed bindings, and never part of an audit
 * document, a detector input or a model context.
 */
export const guardEmailProviderRoutingSchema = z
  .object({
    channel: z.literal('email'),
    /** The normalised mailbox address the reply is sent from. */
    from: z.string().min(3).max(320).regex(PROVIDER_SMTP_FROM_PATTERN),
    /** The provider Message-ID this reply is threaded under, when it is a reply. */
    inReplyTo: guardMessageIdSchema.optional(),
    /** The reference chain, in the order the transport will send it. */
    references: z.array(guardMessageIdSchema).max(10).optional(),
  })
  .strict();

export type GuardEmailProviderRouting = z.infer<typeof guardEmailProviderRoutingSchema>;

/**
 * The provider routing an outbound effect is dispatched with, discriminated by channel.
 *
 * Only the channels whose transport needs routing material the decision would otherwise not
 * cover have a shape here. A channel without one passes no routing and keeps exactly the
 * candidate and digest it had before this shape existed.
 */
export const guardOutboundProviderRoutingSchema = z.discriminatedUnion('channel', [
  guardVoiceProviderRoutingSchema,
  guardEmailProviderRoutingSchema,
]);

export type GuardOutboundProviderRouting = z.infer<typeof guardOutboundProviderRoutingSchema>;

/**
 * The restricted document one outbox intent stores.
 *
 * It is the admitted sanitized projection plus, when the transport needs it, the exact provider
 * routing the effect is dispatched with. The routing is a bounded, typed, channel-discriminated
 * member beside the content fields rather than part of them: the sanitized fields keep their own
 * strict shape, a projection or an audit reader never sees the route, and an intent written
 * before the member existed is still a valid document that simply carries no route.
 */
export const guardOutboxFieldsSchema = guardSanitizedFieldsSchema
  .extend({ providerRouting: guardOutboundProviderRoutingSchema.optional() })
  .strict();

export type GuardOutboxFields = z.infer<typeof guardOutboxFieldsSchema>;

/**
 * The sanitized projection of an outbox document, without its provider routing.
 *
 * The keyed digest, the checked projection and every reader of admitted content take this shape:
 * the route is compared separately and is never folded into the content document that a
 * projection, an audit event or a detector input is built from.
 */
export function guardSanitizedFieldsOf(fields: GuardOutboxFields): GuardSanitizedFields {
  return {
    text: fields.text,
    ...(fields.subject === undefined ? {} : { subject: fields.subject }),
    ...(fields.segments === undefined ? {} : { segments: fields.segments }),
    ...(fields.template === undefined ? {} : { template: fields.template }),
    ...(fields.values === undefined ? {} : { values: fields.values }),
  };
}

/** `sha256:` for non-secret derivations, `hmac-sha256:` for keyed content bindings. */
export const guardBindingDigestSchema = z
  .string()
  .regex(/^(sha256|hmac-sha256):[a-f0-9]{64}$/);

/**
 * A server-created checked projection.
 *
 * Callers must never deserialize this document as proof that caller-supplied text is safe:
 * the composition verifies `bindingDigest` against the restricted record it wrote. The
 * `recipient` is routing material and is kept in the restricted store, outside audit and
 * outside model context.
 */
export const checkedProjectionSchema = z
  .object({
    contractVersion: contractVersionSchema,
    projectionId: uuidSchema,
    companyId: uuidSchema,
    direction: guardDirectionSchema,
    stage: guardStageSchema,
    logicalRequestId: uuidSchema,
    settingsRevision: z.number().int().min(0).max(1_000_000),
    rulesetRelease: guardRulesetReleaseSchema,
    detectorRelease: z.literal(GUARD_DETECTOR_RELEASE),
    recipient: channelAddressSchema.optional(),
    fields: guardSanitizedFieldsSchema,
    decisionIds: z.array(uuidSchema).min(1).max(20),
    bindingDigest: guardBindingDigestSchema,
    issuedAt: timestampSchema,
  })
  .strict();

export type CheckedProjection = z.infer<typeof checkedProjectionSchema>;

/** A slot as a booking provider states it; timezone-free and opaque. */
export const guardSlotSchema = z
  .object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    startTime: z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/),
  })
  .strict();

export type GuardSlot = z.infer<typeof guardSlotSchema>;

/**
 * The authoritative quote a booking change is bound to.
 *
 * `fee` is validated as money elsewhere; the guard additionally requires an integer,
 * non-negative amount in exactly the ceiling's currency. `bookingRevision` and
 * `availabilityRevision` are the provider's freshness tokens: a change in either makes an
 * earlier confirmation stale.
 */
export const authoritativeQuoteSchema = z
  .object({
    companyId: uuidSchema,
    bookingId: uuidSchema,
    quoteId: uuidSchema,
    serviceId: uuidSchema.optional(),
    fromSlot: guardSlotSchema,
    toSlot: guardSlotSchema,
    fee: moneySchema,
    available: z.boolean(),
    changeable: z.boolean(),
    bookingRevision: z.number().int().min(1),
    availabilityRevision: z.number().int().min(0),
    issuedAt: timestampSchema,
    expiresAt: timestampSchema,
  })
  .strict();

export type AuthoritativeQuote = z.infer<typeof authoritativeQuoteSchema>;

/** The restricted record that binds a proposal to the quote it was evaluated against. */
export const guardQuoteBindingSchema = z
  .object({
    companyId: uuidSchema,
    proposalId: uuidSchema,
    parametersDigest: digestSchema,
    bookingId: uuidSchema,
    quoteId: uuidSchema,
    serviceId: uuidSchema.optional(),
    fromSlot: guardSlotSchema,
    toSlot: guardSlotSchema,
    feeMinor: z.number().int().nonnegative(),
    currency: z.string().regex(/^[A-Z]{3}$/),
    bookingRevision: z.number().int().min(1),
    availabilityRevision: z.number().int().min(0),
    issuedAt: timestampSchema,
    expiresAt: timestampSchema,
    recordedAt: timestampSchema,
  })
  .strict();

export type GuardQuoteBinding = z.infer<typeof guardQuoteBindingSchema>;

/** How an unmatched but well-formed candidate was admitted. */
export function guardOutcomeAdmitsContent(outcome: GuardOutcome): boolean {
  return outcome === 'allow' || outcome === 'redact';
}
