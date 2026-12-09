import type {
  ChannelAddress,
  GuardProjectedField,
  GuardReasonCode,
  GuardTemplateRef,
  OutboundMessage,
} from '@teekirol/shared-types';

import { guardRefusalDetail, type ChannelContentGuard, type ChannelGuardScope } from './channel.js';

/**
 * The projection one outbound message actually delivers.
 *
 * A reply says more than its body. A next-step summary, a record label, an external reference
 * and a template id all reach the addressee, so each is a candidate in its own right and must
 * be decided before the transport sees the message. The set of fields, their stable names and
 * their exactness live here, in the shared guard package, so every writer that publishes a
 * reply checks the same projection: the transactional transcript writer inside the API and the
 * standalone send helper the transport package ships cannot drift apart, and a field added to
 * the contract is checked by both.
 *
 * Two kinds of field:
 *
 * - prose a writer composed (`next_step.summary`), where the admitted masked projection still
 *   says the same thing;
 * - a reference, template identity or grounded fact, where a masked value would assert
 *   something else. Those are published exactly as decided or refused outright.
 *
 * The fields are not a second decision taken after the body. They are one candidate with it:
 * the channel guard decides the body and the field tuple in a single preparation evaluation,
 * binds both in the keyed candidate and stores the decided value of every field with the
 * admitted projection. The transport then receives the claim's values, so nothing it sends was
 * resolved by the caller after the decision was taken.
 */

export type OutboundProjectionField = GuardProjectedField;

/** The display values a reply carries besides its body, in a stable order. */
export function outboundProjectionFields(message: OutboundMessage): readonly OutboundProjectionField[] {
  const fields: OutboundProjectionField[] = [];
  const claim = message.resolutionClaim;
  if (claim.kind === 'next_step') {
    fields.push({ key: 'resolutionClaim.summary', text: claim.summary, exact: false });
  }
  if (claim.kind === 'answer_from_record') {
    fields.push({ key: 'resolutionClaim.sourceRecord', text: claim.sourceRecord, exact: true });
  }
  if (claim.kind === 'action_confirmed') {
    fields.push({
      key: 'resolutionClaim.externalReference',
      text: claim.externalReference,
      exact: true,
    });
  }
  if (message.content.templateId !== undefined) {
    fields.push({ key: 'content.templateId', text: message.content.templateId, exact: true });
  }
  return fields;
}

/** The reply with its decided field values in place of the originals. */
export function withProjectedFields(
  message: OutboundMessage,
  values: ReadonlyMap<string, string>,
): OutboundMessage {
  const claim = message.resolutionClaim;
  const summary = values.get('resolutionClaim.summary');
  const sourceRecord = values.get('resolutionClaim.sourceRecord');
  const externalReference = values.get('resolutionClaim.externalReference');
  const templateId = values.get('content.templateId');
  return {
    ...message,
    content: {
      ...message.content,
      ...(templateId === undefined ? {} : { templateId }),
    },
    resolutionClaim:
      claim.kind === 'next_step' && summary !== undefined
        ? { kind: 'next_step', summary }
        : claim.kind === 'answer_from_record' && sourceRecord !== undefined
          ? { ...claim, sourceRecord }
          : claim.kind === 'action_confirmed' && externalReference !== undefined
            ? { ...claim, externalReference }
            : claim,
  };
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

export type ProjectedMessage =
  | { readonly kind: 'projected'; readonly message: OutboundMessage }
  /**
   * The claim does not carry the value this message delivers, or the value it carries is not
   * the exact one the candidate named: nothing may be sent from it.
   */
  | { readonly kind: 'refused'; readonly code: GuardReasonCode; readonly detail: string };

function refuse(code: GuardReasonCode): ProjectedMessage {
  return { kind: 'refused', code, detail: guardRefusalDetail(code) };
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
    if (value === undefined) return refuse('authority_missing');
    if (field.exact && value !== field.text) return refuse('protected_term_masked');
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
  return { kind: 'projected', message: withProjectedFields(admitted, decided) };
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
 * The body and every other value the message delivers are handed to one preparation
 * evaluation, so the decision, the keyed candidate and the stored projection cover the whole
 * thing: an unavailable field audit or a refused subsidiary value stops the message before the
 * one dispatch attempt is claimed, and a claimed effect is never reported for a payload whose
 * fields were not all approved. A resubmission that changes a field is a conflicting reuse — a
 * linked refusal — rather than a second decision taken behind the recorded one.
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
