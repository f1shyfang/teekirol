import { createHmac } from 'node:crypto';

import {
  canonicalJson,
  guardBindingDigestSchema,
  type Channel,
  type ChannelAddress,
  type GuardDirection,
  type GuardInboundDeliveryFacts,
  type GuardOutboundProviderRouting,
  type GuardProjectedField,
  type GuardSanitizedFields,
  type GuardStage,
  type GuardTemplateRef,
} from '@teekirol/shared-types';

import type { ContentEndpointLimits } from './content.js';

/**
 * Keyed content bindings and replay fingerprints.
 *
 * A fingerprint exists only to notice that one logical request was reused with different
 * content. It is keyed, tenant-scoped, expiring and restricted; proof inputs (a verification
 * answer, a document) are never included. The secret is a credential supplied by the
 * composition root: there is no default, none is derived from other configuration, and it is
 * never logged or stored next to the fingerprint.
 */

export interface GuardFingerprintKey {
  /** Which key produced a fingerprint; retained so an old row stays interpretable. */
  readonly keyVersion: string;
  /** The key material. Never record, log or return this value. */
  readonly secret: string;
}

export function assertUsableFingerprintKey(key: GuardFingerprintKey): void {
  if (typeof key.keyVersion !== 'string' || key.keyVersion.length < 1 || key.keyVersion.length > 32) {
    throw new TypeError('the fingerprint key version must be 1 to 32 characters');
  }
  if (typeof key.secret !== 'string' || key.secret.length < 32) {
    throw new TypeError('the fingerprint key must carry at least 32 characters of key material');
  }
}

/** `hmac-sha256:<hex>` over the canonical JSON of `value`. */
export function keyedDigest(value: unknown, key: GuardFingerprintKey): string {
  assertUsableFingerprintKey(key);
  const mac = createHmac('sha256', key.secret).update(canonicalJson(value), 'utf8').digest('hex');
  return guardBindingDigestSchema.parse(`hmac-sha256:${mac}`);
}

/**
 * The keyed binding of one outbound intent.
 *
 * It covers the exact sanitized fields *and* the exact scope they may be sent in: the company,
 * the logical request, the channel and the scoped recipient. A claim recomputes it before any
 * provider I/O, so a stored intent whose recipient or admitted fields were altered after the
 * decision was written cannot be dispatched.
 *
 * The provider routing is covered only when the intent carries one: a route added, removed or
 * changed under the same effect produces a different digest, while an intent of a channel that
 * needs no routing keeps exactly the digest it was stored with before this member existed.
 */
export function outboxBindingDigest(
  input: {
    readonly companyId: string;
    readonly logicalRequestId: string;
    readonly channel: Channel;
    readonly recipient: ChannelAddress;
    readonly decisionId: string;
    readonly fields: GuardSanitizedFields;
    /** The exact restricted route the effect is dispatched with, when the channel carries one. */
    readonly providerRouting?: GuardOutboundProviderRouting;
  },
  key: GuardFingerprintKey,
): string {
  return keyedDigest(
    {
      scope: 'guard.outbox',
      companyId: input.companyId,
      logicalRequestId: input.logicalRequestId,
      channel: input.channel,
      recipient: { channel: input.recipient.channel, address: input.recipient.address },
      decisionId: input.decisionId,
      fields: input.fields,
      // Absent keeps the digest it already had; present is part of the binding, so the route
      // cannot be replaced after the decision without the claim refusing it.
      ...(input.providerRouting === undefined
        ? {}
        : { providerRouting: providerRoutingSlot(input.providerRouting) }),
    },
    key,
  );
}

/** The stable encoding of one provider route, with absence kept distinct from a value. */
function providerRoutingSlot(routing: GuardOutboundProviderRouting): Record<string, unknown> {
  switch (routing.channel) {
    case 'voice':
      return {
        channel: 'voice',
        serviceNumber: routing.serviceNumber,
        callId: routing.callId,
        // A route that carries the verified case and verification pair is bound with it, so the
        // same reply cannot be dispatched for another case on the same call. A route without one
        // — every route written before the pair existed, and a fixed pre-case prompt — keeps the
        // digest it was stored with.
        ...(routing.authority === undefined
          ? {}
          : {
              authority: {
                caseId: routing.authority.caseId,
                verificationId: routing.authority.verificationId,
              },
            }),
      };
    case 'email':
      return {
        channel: 'email',
        from: routing.from,
        inReplyTo: slot(routing.inReplyTo),
        references: slot(routing.references === undefined ? undefined : [...routing.references]),
      };
  }
}

export interface ReplayCandidate {
  readonly companyId: string;
  readonly logicalRequestId: string;
  readonly stage: GuardStage;
  readonly direction?: GuardDirection;
  readonly channel?: Channel;
  /** The authenticated route the candidate arrived on or leaves through. */
  readonly endpointRef?: string;
  /** The exact destination of an outbound effect, never a masked or normalised-away value. */
  readonly recipient?: ChannelAddress;
  readonly caseId?: string;
  readonly text: string;
  readonly subject?: string;
  readonly attachments?: readonly string[];
  /**
   * The stable delivery facts of an inbound item: the trusted sender, the declared route, the
   * declared attachments, the consent it asserts and the references it carries. They are part
   * of the candidate because they are what the downstream message, the delivery ledger and a
   * later customer action are built from — a retry that keeps the body but changes one of them
   * describes a different delivery.
   */
  readonly delivery?: GuardInboundDeliveryFacts;
  /**
   * The exact restricted route an outbound effect is dispatched with, when the channel carries
   * one: the provisioned number and call for a spoken reply, the authorised SMTP `From` and the
   * exact reply target and references for a mail reply.
   *
   * It is part of the candidate because it is what the transport acts on: a resubmission that
   * keeps the body but dispatches the same effect on another call, another service number or
   * another sender describes a different send. A channel that carries no routing passes none, so
   * its candidate — and every recorded fingerprint — is exactly what it was before this member
   * existed.
   */
  readonly providerRouting?: GuardOutboundProviderRouting;
  readonly structuredNames?: readonly string[];
  readonly protectedTerms?: readonly string[];
  readonly endpointLimits?: ContentEndpointLimits;
  /** The approved template identity and revision the rendered text belongs to. */
  readonly template?: GuardTemplateRef;
  /**
   * Every other value the message delivers, as the decision read it: the next-step summary,
   * the record label, the external reference, the template id. They are part of the candidate
   * so a resubmission that keeps the body but changes one of them is a conflicting reuse
   * rather than the same decision.
   */
  readonly fields?: readonly GuardProjectedField[];
}

/**
 * One optional part of the tuple, with absence, an explicit null and a value kept apart.
 *
 * Collapsing them into an empty string would make a missing subject and an empty subject the
 * same candidate, and a missing attachment list and an empty one the same request. Each state
 * therefore has its own encoding inside the keyed digest.
 */
function slot(value: unknown): Record<string, unknown> {
  if (value === undefined) return { state: 'absent' };
  if (value === null) return { state: 'null' };
  return { state: 'present', value };
}

function templateSlot(template: GuardTemplateRef | undefined): Record<string, unknown> {
  if (template === undefined) return slot(undefined);
  return slot({ templateId: template.templateId, version: slot(template.version) });
}

function limitsSlot(limits: ContentEndpointLimits | undefined): Record<string, unknown> {
  if (limits === undefined) return slot(undefined);
  return slot({
    messageBodyCodeUnits: slot(limits.messageBodyCodeUnits),
    emailSubjectCodeUnits: slot(limits.emailSubjectCodeUnits),
    smsSegments: slot(limits.smsSegments),
    callbackEnvelopeBytes: slot(limits.callbackEnvelopeBytes),
  });
}

/**
 * The stable delivery facts of one inbound candidate, with absence kept distinct.
 *
 * The consent evidence is bound as it authorizes work: the status, the internal reference and
 * the capture instant, none of which is a callback's own receipt time. The reply target and the
 * reference chain are separate members, so a delivery that named no reply target cannot be read
 * back as one that did, and the order the callback listed its references in is preserved.
 *
 * The version is part of the tuple: a later change to what the facts cover produces a different
 * value instead of silently comparing a new shape with an old record.
 */
function deliverySlot(facts: GuardInboundDeliveryFacts): Record<string, unknown> {
  return {
    version: 'v1',
    sender:
      facts.sender === undefined
        ? { state: 'absent' }
        : { state: 'present', channel: facts.sender.channel, address: facts.sender.address },
    route: slot(facts.route === undefined ? undefined : [...facts.route]),
    attachments: slot(facts.attachments === undefined ? undefined : [...facts.attachments]),
    consent:
      facts.consent === undefined
        ? { state: 'absent' }
        : {
            state: 'present',
            status: facts.consent.status,
            consentId: slot(facts.consent.consentId),
            capturedAt: slot(facts.consent.capturedAt),
          },
    inReplyTo: slot(facts.inReplyTo),
    references: slot(facts.references === undefined ? undefined : [...facts.references]),
    // A surface that binds no call keeps exactly the digest it had before the member existed,
    // so a legacy record still proves an equal replay of the same delivery.
    ...(facts.callId === undefined ? {} : { callId: facts.callId }),
  };
}

/**
 * The canonical complete tuple of one candidate.
 *
 * Everything that is delivered is in it, so two requests cannot differ in a field the decision
 * admitted and still compare equal: the authenticated route and exact recipient, the case, the
 * attachment presence, the complete content fields, the template identity and revision, and
 * the direction, stage and effect identity themselves. Proof inputs are deliberately absent,
 * so a verification answer never enters a fingerprint.
 *
 * The measurements of one attempt's envelope — its byte count, the untruncated subject size,
 * the padded body length and the encoded segment count — are deliberately absent. A provider
 * retry re-encodes the same item (a retry counter, a fresh signature) without changing what is
 * being delivered, and the adapter measures the envelope of every attempt against its own cap
 * before this point. Keying the tuple on that number would turn one delivery into a conflict
 * with itself.
 *
 * The delivery facts are the one member that is present only when a caller binds them. A surface
 * that supplies none — web intake, an outbound projection — is therefore compared by exactly the
 * tuple it was compared by before the facts existed, so a recorded fingerprint still proves an
 * equal replay. Fencing an unrelated row because a channel it never had is now absent would
 * invalidate decisions that are still correct.
 */
function canonicalCandidate(scope: string, candidate: ReplayCandidate): Record<string, unknown> {
  return {
    scope,
    companyId: candidate.companyId,
    logicalRequestId: candidate.logicalRequestId,
    stage: candidate.stage,
    direction: slot(candidate.direction),
    channel: slot(candidate.channel),
    endpointRef: slot(candidate.endpointRef),
    recipient: slot(
      candidate.recipient === undefined
        ? undefined
        : { channel: candidate.recipient.channel, address: candidate.recipient.address },
    ),
    caseId: slot(candidate.caseId),
    text: candidate.text,
    subject: slot(candidate.subject),
    // Only the surfaces that provide the facts carry them, and only then do they change the
    // tuple; every other candidate keeps the fingerprint it already had.
    ...(candidate.delivery === undefined ? {} : { delivery: deliverySlot(candidate.delivery) }),
    // The same rule for the restricted provider route: a channel that carries none is compared by
    // exactly the tuple it was compared by before the member existed, so a recorded fingerprint
    // still proves an equal replay.
    ...(candidate.providerRouting === undefined
      ? {}
      : { providerRouting: providerRoutingSlot(candidate.providerRouting) }),
    attachments: slot(candidate.attachments === undefined ? undefined : [...candidate.attachments]),
    structuredNames: slot(
      candidate.structuredNames === undefined ? undefined : [...candidate.structuredNames],
    ),
    protectedTerms: slot(
      candidate.protectedTerms === undefined ? undefined : [...candidate.protectedTerms],
    ),
    endpointLimits: limitsSlot(candidate.endpointLimits),
    template: templateSlot(candidate.template),
    fields: slot(
      candidate.fields === undefined
        ? undefined
        : candidate.fields.map((field) => ({
            key: field.key,
            text: field.text,
            exact: field.exact,
          })),
    ),
  };
}

/**
 * The keyed fingerprint of one logical candidate.
 *
 * `scope` separates unrelated surfaces (for example an inbound intake and an outbound
 * send) that may legitimately share a logical id. Proof inputs are absent from the
 * candidate shape, so they cannot enter the fingerprint by accident. The digest is keyed and
 * stored only in the restricted fingerprint record, so an attachment id, a recipient or a
 * template name inside it is never readable from the tuple itself.
 */
export function replayFingerprint(
  scope: string,
  candidate: ReplayCandidate,
  key: GuardFingerprintKey,
): string {
  return keyedDigest(canonicalCandidate(scope, candidate), key);
}

/**
 * The version of the inbound delivery witness.
 *
 * It is part of the digest, so a later change to what the witness covers produces a different
 * value instead of silently comparing a new descriptor with an old record. `v2` adds the
 * authenticated call and the speech offset the recording is read from; `v3` adds the stable
 * event facts the recovery itself uses — the caller, the registered route, the consent the event
 * asserts and the provider's ordering value — so a resumed turn cannot be replayed onto another
 * caller or another number under the same delivery identity.
 */
export const INBOUND_DELIVERY_WITNESS_VERSION = 'v3';

/**
 * The original delivery one authenticated inbound callback presents.
 *
 * Everything here comes from the authenticated transport and the deployment's own records: the
 * tenant, the endpoint the delivery arrived on, the provider call and event, the authenticated
 * offset the recording is read from, the authoriser's descriptor of that recording — the
 * asset id that matched its allowlist, with the duration and format it holds for it — and the
 * stable facts the resumed event is applied under. The provider body's claimed duration and
 * format are not part of it, and neither is anything the customer said: a transcript, a
 * withheld span and a verification answer are deliberately absent, so this can never become a
 * fingerprint of proof content.
 *
 * The instant the deployment accepted the callback is deliberately absent: a provider retry
 * arrives later and must still compare equal to the original it repeats.
 */
export interface InboundDeliveryWitnessInput {
  readonly companyId: string;
  readonly channel: Channel;
  /** The authenticated endpoint the delivery arrived on. */
  readonly endpointRef: string;
  /** The authenticated provider call this original belongs to. */
  readonly callId: string;
  readonly eventId: string;
  /** The caller the authenticated event presents, and the route it dialled. */
  readonly callerNumber?: string;
  /** The registered number the delivery was addressed to, as the deployment resolved it. */
  readonly route?: readonly string[];
  /** The consent the event asserts, as its status only: the record carries no evidence. */
  readonly consent?: { readonly status: 'granted' | 'withheld' | 'not_requested' };
  /** The provider's own ordering value for this event, which the recovery re-applies. */
  readonly sequence?: number;
  /**
   * The deployment's descriptor of the recording, or absent when the delivery carries no audio
   * of its own (a transcript event).
   */
  readonly audio?: {
    readonly assetId: string;
    readonly durationMs: number;
    readonly format: string;
    /** The authenticated speech offset this delivery's recording is read from. */
    readonly offsetMs: number;
  };
}

/**
 * The restricted, keyed witness of one original inbound delivery.
 *
 * It is independent of the content decision: an intake checkpoint records what was said, and
 * this records *which original* was said into. A retry that presents a different recording, a
 * different endpoint, a different event, another caller or another consent instruction
 * recomputes a different witness, so the platform can tell "the same delivery again" from
 * "another delivery under the same event id" before it resumes a sanitized transcript.
 */
export function inboundDeliveryWitness(
  input: InboundDeliveryWitnessInput,
  key: GuardFingerprintKey,
): string {
  return keyedDigest(
    {
      scope: 'guard.inbound.delivery',
      version: INBOUND_DELIVERY_WITNESS_VERSION,
      companyId: input.companyId,
      channel: input.channel,
      endpointRef: input.endpointRef,
      callId: input.callId,
      eventId: input.eventId,
      callerNumber: slot(input.callerNumber),
      route: slot(input.route === undefined ? undefined : [...input.route]),
      consent:
        input.consent === undefined
          ? { state: 'absent' }
          : { state: 'present', status: input.consent.status },
      sequence: slot(input.sequence),
      audio:
        input.audio === undefined
          ? { state: 'absent' }
          : {
              state: 'present',
              assetId: input.audio.assetId,
              durationMs: input.audio.durationMs,
              format: input.audio.format,
              offsetMs: input.audio.offsetMs,
            },
    },
    key,
  );
}
