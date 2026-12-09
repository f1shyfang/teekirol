import {
  resolutionClaimSchema,
  type ChannelAddress,
  type GuardProjectedField,
  type GuardReasonCode,
  type GuardTemplateRef,
  type OutboundMessage,
  type ResolutionClaim,
} from '@teekirol/shared-types';

import { guardRefusalDetail, type ChannelContentGuard, type ChannelGuardScope } from './channel.js';

/**
 * The projection one outbound message actually delivers.
 *
 * A reply says more than its body. The *whole* resolution claim reaches the addressee: which
 * kind of claim it is, the next-step summary, the record label and its read time, the
 * external reference, the operation it names and the reason it is still pending — plus a
 * template id. Each is a candidate in its own right and must be decided before the transport
 * sees the message. The set of fields, their stable names and their exactness live here, in
 * the shared guard package, so every writer that publishes a reply checks the same
 * projection: the transactional transcript writer inside the API and the standalone send
 * helper the transport package ships cannot drift apart, and a field added to the contract is
 * checked by both.
 *
 * Two kinds of field:
 *
 * - prose a writer composed (`resolutionClaim.summary`), where the admitted masked projection
 *   still says the same thing;
 * - the discriminator, a reference, template identity or grounded operation fact, where a
 *   masked value would assert something else. Those are published exactly as decided or
 *   refused outright.
 *
 * The discriminator is a field like any other, and it is what makes the claim complete. Two
 * claims that differ only in *why* an update is pending, or only in which operation they
 * describe, produce different field tuples, so they cannot be compared equal, cannot share one
 * keyed candidate and cannot be resumed onto each other's recorded decision. The reverse rules
 * follow from the same shape: a claim is never assembled from the caller's copy of a member,
 * and a value that does not satisfy the shared contract is a refusal rather than a claim that
 * TypeScript's types alone would allow.
 *
 * The fields are not a second decision taken after the body. They are one candidate with it:
 * the channel guard decides the body and the field tuple in a single preparation evaluation,
 * binds both in the keyed candidate and stores the decided value of every field with the
 * admitted projection. The transport then receives the claim's values, so nothing it sends was
 * resolved by the caller after the decision was taken.
 */

export type OutboundProjectionField = GuardProjectedField;

/** The stable field names a reply's claim and template are stored and compared by. */
const CLAIM_KIND = 'resolutionClaim.kind';
const CLAIM_SUMMARY = 'resolutionClaim.summary';
const CLAIM_SOURCE_RECORD = 'resolutionClaim.sourceRecord';
const CLAIM_READ_AT = 'resolutionClaim.readAt';
const CLAIM_OPERATION = 'resolutionClaim.operationId';
const CLAIM_REASON = 'resolutionClaim.reason';
const CLAIM_EXTERNAL_REFERENCE = 'resolutionClaim.externalReference';
const CONTENT_TEMPLATE_ID = 'content.templateId';

/** The complete claim of a reply, plus its template id, in a stable order. */
export function outboundProjectionFields(message: OutboundMessage): readonly OutboundProjectionField[] {
  const fields: OutboundProjectionField[] = [];
  const claim = message.resolutionClaim;
  // The discriminator is decided and stored first: without it a stored projection does not
  // say which claim it is, and the members below would be the only thing left to compare.
  fields.push({ key: CLAIM_KIND, text: claim.kind, exact: true });
  switch (claim.kind) {
    case 'next_step':
      fields.push({ key: CLAIM_SUMMARY, text: claim.summary, exact: false });
      break;
    case 'answer_from_record':
      fields.push({ key: CLAIM_SOURCE_RECORD, text: claim.sourceRecord, exact: true });
      fields.push({ key: CLAIM_READ_AT, text: claim.readAt, exact: true });
      break;
    case 'action_confirmed':
      fields.push({ key: CLAIM_OPERATION, text: claim.operationId, exact: true });
      fields.push({ key: CLAIM_EXTERNAL_REFERENCE, text: claim.externalReference, exact: true });
      break;
    case 'pending_update':
      fields.push({ key: CLAIM_OPERATION, text: claim.operationId, exact: true });
      fields.push({ key: CLAIM_REASON, text: claim.reason, exact: true });
      break;
    case 'none':
      break;
  }
  if (message.content.templateId !== undefined) {
    fields.push({ key: CONTENT_TEMPLATE_ID, text: message.content.templateId, exact: true });
  }
  return fields;
}

export type ProjectedMessage =
  | { readonly kind: 'projected'; readonly message: OutboundMessage }
  /**
   * The claim does not carry the value this message delivers, or the value it carries is not
   * the exact one the candidate named, or the decided values do not form a claim the shared
   * contract accepts: nothing may be sent from it.
   */
  | { readonly kind: 'refused'; readonly code: GuardReasonCode; readonly detail: string };

/** The refusal shape on its own, so the claim decoder can name it without the union. */
function refusal(
  code: GuardReasonCode,
): { readonly kind: 'refused'; readonly code: GuardReasonCode; readonly detail: string } {
  return { kind: 'refused', code, detail: guardRefusalDetail(code) };
}

function missing(): ProjectedMessage {
  return refusal('authority_missing');
}

/**
 * The typed claim the decided values prove.
 *
 * The discriminator selects the members, each member is read from the decided values only, and
 * the assembled object is parsed by the shared contract. A member the projection never decided
 * is missing authority rather than an invitation to use the caller's value, and a value the
 * union would not accept — an unknown reason, a reference that is not a uuid, an unpaired
 * surrogate — is refused instead of being admitted because its TypeScript type says it fits.
 */
function projectClaim(
  values: ReadonlyMap<string, string>,
):
  | { readonly kind: 'claim'; readonly claim: ResolutionClaim }
  | { readonly kind: 'refused'; readonly code: GuardReasonCode; readonly detail: string } {
  const kind = values.get(CLAIM_KIND);
  if (kind === undefined) return refusal('authority_missing');

  let candidate: Record<string, string>;
  switch (kind) {
    case 'none':
      candidate = { kind };
      break;
    case 'next_step': {
      const summary = values.get(CLAIM_SUMMARY);
      if (summary === undefined) return refusal('authority_missing');
      candidate = { kind, summary };
      break;
    }
    case 'answer_from_record': {
      const sourceRecord = values.get(CLAIM_SOURCE_RECORD);
      const readAt = values.get(CLAIM_READ_AT);
      if (sourceRecord === undefined || readAt === undefined) return refusal('authority_missing');
      candidate = { kind, sourceRecord, readAt };
      break;
    }
    case 'action_confirmed': {
      const operationId = values.get(CLAIM_OPERATION);
      const externalReference = values.get(CLAIM_EXTERNAL_REFERENCE);
      if (operationId === undefined || externalReference === undefined) return refusal('authority_missing');
      candidate = { kind, operationId, externalReference };
      break;
    }
    case 'pending_update': {
      const operationId = values.get(CLAIM_OPERATION);
      const reason = values.get(CLAIM_REASON);
      if (operationId === undefined || reason === undefined) return refusal('authority_missing');
      candidate = { kind, operationId, reason };
      break;
    }
    // A discriminator no release ever wrote is not a claim this build can reconstruct.
    default:
      return refusal('invalid_request_shape');
  }

  const parsed = resolutionClaimSchema.safeParse(candidate);
  if (!parsed.success) return refusal('invalid_request_shape');
  return { kind: 'claim', claim: parsed.data };
}

/** The values one won dispatch claim decided, exactly as the channel guard hands them back. */
export interface ClaimedProjection {
  /** The stored destination the decision and the claim were bound to. */
  readonly recipient: ChannelAddress;
  /** The admitted body, exactly as the claim stored it. */
  readonly text: string;
  /** The stored template identity, when the send uses one. */
  readonly template?: GuardTemplateRef;
  /** The decided value of every other field the send delivers. */
  readonly values?: Readonly<Record<string, string>>;
}

/**
 * The reply with its decided field values in place of the originals.
 *
 * Every delivered field, the discriminator included, comes from `values`. The caller's own
 * claim is not consulted for a single member: a projection that did not decide one has no
 * authority to publish it, and a template the projection did not decide is not carried over
 * either.
 */
export function withProjectedFields(
  message: OutboundMessage,
  values: ReadonlyMap<string, string>,
): ProjectedMessage {
  const templateId = values.get(CONTENT_TEMPLATE_ID);
  if (message.content.templateId !== undefined && templateId === undefined) return missing();
  const claim = projectClaim(values);
  if (claim.kind === 'refused') return claim;
  return {
    kind: 'projected',
    message: {
      ...message,
      content: {
        ...message.content,
        ...(templateId === undefined ? {} : { templateId }),
      },
      resolutionClaim: claim.claim,
    },
  };
}

/**
 * Rebuild a message from the projection its claim decided.
 *
 * The caller's own copy of the body, the destination, the template and the claim fields is not
 * used. A field the message delivers must have a decided value, and an exact field must be the
 * value the candidate named: a missing value is a fence rather than a reason to fall back, and
 * a substituted reference is refused instead of published in an altered form.
 */
export function projectClaimedMessage(
  message: OutboundMessage,
  claimed: ClaimedProjection,
): ProjectedMessage {
  const decided = new Map<string, string>();
  for (const field of outboundProjectionFields(message)) {
    const value = claimed.values?.[field.key];
    if (value === undefined) return missing();
    if (field.exact && value !== field.text) return refusal('protected_term_masked');
    decided.set(field.key, value);
  }
  const admitted: OutboundMessage = {
    ...message,
    to: claimed.recipient,
    content: {
      ...message.content,
      text: claimed.text,
      ...(claimed.template === undefined ? {} : { templateId: claimed.template.templateId }),
    },
  };
  return withProjectedFields(admitted, decided);
}

export interface OutboundProjectionInput {
  readonly message: OutboundMessage;
  readonly scope: ChannelGuardScope;
  readonly at: string;
}

export type OutboundProjectionVerdict =
  /** The exact message to hand to the transport, from the claim that won the attempt. */
  | {
      readonly kind: 'projected';
      readonly message: OutboundMessage;
      readonly decisionId: string;
      readonly claimDecisionId: string;
      readonly claimToken: string;
      readonly intentId: string;
    }
  /** The platform refused a candidate of this projection: nothing may be sent. */
  | { readonly kind: 'refused'; readonly code: GuardReasonCode; readonly detail: string }
  /** A live dispatch attempt already holds this exact effect: send nothing. */
  | { readonly kind: 'in_flight'; readonly decisionId: string; readonly intentId: string }
  /**
   * This exact projection was already recorded as sent: a known, unchanged duplicate. It is
   * not a new attempt and nothing may be sent, but it is not a refusal either.
   */
  | { readonly kind: 'known_sent'; readonly decisionId: string; readonly intentId: string }
  /** The guard could not decide: a retryable failure, never an acknowledgement. */
  | { readonly kind: 'unavailable' };

/**
 * Decide one complete outbound projection and claim its single dispatch attempt.
 *
 * The body and every other value the message delivers, the claim's discriminator and operation
 * facts among them, are handed to one preparation evaluation, so the decision, the keyed
 * candidate and the stored projection cover the whole thing: an unavailable field audit or a
 * refused subsidiary value stops the message before the one dispatch attempt is claimed, and a
 * claimed effect is never reported for a payload whose fields were not all approved. A
 * resubmission that changes a field is a conflicting reuse — a linked refusal — rather than a
 * second decision taken behind the recorded one.
 *
 * The message returned is built from the claim's recorded body, recipient, template and decided
 * field values, never from the caller's own copy of them.
 */
export async function authorizeOutboundProjection(
  guard: ChannelContentGuard,
  input: OutboundProjectionInput,
): Promise<OutboundProjectionVerdict> {
  const { message, scope, at } = input;
  const fields = outboundProjectionFields(message);

  const verdict = await guard.authorizeOutbound({
    companyId: scope.companyId,
    channel: scope.channel,
    endpointRef: scope.endpointRef,
    effectId: message.messageId,
    recipient: { channel: message.to.channel, address: message.to.address },
    text: message.content.text,
    ...(message.content.templateId === undefined
      ? {}
      : { template: { templateId: message.content.templateId } }),
    ...(fields.length === 0 ? {} : { fields }),
    caseId: message.caseId,
    at,
  });
  if (verdict.kind === 'withhold') {
    return { kind: 'refused', code: verdict.code, detail: guardRefusalDetail(verdict.code) };
  }
  if (verdict.kind === 'unavailable') return { kind: 'unavailable' };
  if (verdict.kind === 'in_flight') {
    return verdict.status === 'sent'
      ? { kind: 'known_sent', decisionId: verdict.decisionId, intentId: verdict.intentId }
      : { kind: 'in_flight', decisionId: verdict.decisionId, intentId: verdict.intentId };
  }

  const projected = projectClaimedMessage(message, {
    recipient: verdict.recipient,
    text: verdict.fields.text,
    ...(verdict.template === undefined ? {} : { template: verdict.template }),
    ...(verdict.fields.values === undefined ? {} : { values: verdict.fields.values }),
  });
  if (projected.kind === 'refused') return projected;

  return {
    kind: 'projected',
    message: projected.message,
    decisionId: verdict.decisionId,
    claimDecisionId: verdict.claimDecisionId,
    claimToken: verdict.claimToken,
    intentId: verdict.intentId,
  };
}
