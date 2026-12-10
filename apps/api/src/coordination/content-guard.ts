import { createHash } from 'node:crypto';
import type {
  GuardDecisionService,
  GuardEvaluation,
  GuardScope,
} from '@teekirol/guardrails';
import type { CoordinationScope } from '@teekirol/shared-types';
import {
  coordinationPublicationGuardRequestId,
  coordinationReplyGuardRequestId,
  coordinationSendGuardRequestId,
  type CoordinationContentGuardPort,
  type CoordinationContentVerdict,
  type CoordinationPublicationContentInput,
  type CoordinationReplyContentInput,
  type CoordinationSendContentInput,
} from '@teekirol/workflow-engine/coordination';

/**
 * The production guard the coordination boundaries call.
 *
 * The engine names three points at which coordination content becomes durable — the
 * authenticated reply, the final send claim and the customer-facing result — and asks one port
 * to decide each of them inside the transaction the boundary already holds. This adapter is
 * that port, so there is no second path by which a reply, a send or a publication could skip
 * the platform rules.
 *
 * Three properties matter more than the code below:
 *
 * - **Same transaction, never a nested one.** The coordination scope and the guard scope are
 *   members of one company-scoped store scope (`ConciergeStore` binds both). The decision, its
 *   ledger row and the durable effect it admits therefore commit together or not at all. The
 *   adapter narrows the scope it was handed and refuses — never opens — a second transaction.
 * - **Identity, never content.** Each decision's logical request id is the helper the engine
 *   already exports: an intent and inbox key, a send key, a result id. No id is derived from a
 *   body, a subject or a digest of either, so a redelivery decides the same candidate and a
 *   different body under the same identity is a conflict rather than a second read.
 * - **No unguarded fallback.** `allow` is returned only when the decision allowed the exact
 *   text the caller presented. A redaction is reported as a withhold, because the customer
 *   approved those words and a masked substitute would make a claim they never read.
 */

/** The guard scope the store paired with this coordination scope, or a thrown refusal. */
function guardScopeOf(scope: CoordinationScope): GuardScope {
  const candidate = (scope as unknown as { readonly guard?: Partial<GuardScope> }).guard;
  if (
    candidate === undefined ||
    candidate === null ||
    typeof candidate.settings?.readActive !== 'function' ||
    typeof candidate.decisions?.find !== 'function'
  ) {
    // The caller passed a scope that is not the shared store transaction. Nothing is decided
    // and nothing is written: the boundary must fail closed rather than proceed unchecked.
    throw new TypeError('coordination guard: the coordination scope carries no guard scope');
  }
  return candidate as GuardScope;
}

/**
 * The logical request id the decision ledger stores, shaped as a UUID and scoped to the caller.
 *
 * The id stays content-independent: company, case, the boundary's own identity key and the
 * settings revision in force. A tightened revision therefore decides the content again
 * instead of replaying an earlier allow.
 */
function scopedRequestId(companyId: string, caseId: string, key: string, revision: number): string {
  const hash = createHash('sha256')
    .update(JSON.stringify([companyId, caseId, key, revision]))
    .digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

/** The revision in force for this company, read inside the caller's transaction. */
async function activeRevisionOf(scope: GuardScope, companyId: string): Promise<number> {
  await scope.settings.fence(companyId);
  return (await scope.settings.readActive(companyId))?.revision ?? 0;
}

/** The customer copy for each enumerated merchant answer. */
const ANSWER_TEXT: Readonly<Record<string, string>> = {
  yes: 'They answered yes, they offer step-free entry.',
  no: 'They answered no, they do not offer step-free entry.',
  unknown: 'They did not confirm whether they offer step-free entry.',
};

/**
 * The exact text a result shows a customer: the answer, the attribution that sources it and
 * the reason the record carries. The publication guard decides this string, and the transcript
 * projection sends this same string, so what was decided is what is read.
 */
export function renderedPublicationText(input: CoordinationPublicationContentInput): string {
  const displayName = input.attribution?.displayName ?? 'the merchant';
  if (input.outcome === 'answered' && input.answer !== undefined) {
    const answer = ANSWER_TEXT[input.answer] ?? ANSWER_TEXT.unknown;
    return `I asked ${displayName} whether they offer step-free entry. ${answer}`;
  }
  return input.reason.length === 0
    ? `I could not get a clear answer from ${displayName}. An adviser will follow up.`
    : input.reason;
}

/**
 * The technical reasons a recorded decision carries when the guard itself faulted rather than
 * finding the content at fault.
 */
const GUARD_FAULT_REASONS: readonly string[] = [
  'guard_settings_unavailable',
  'guard_decision_unavailable',
];

/** The one detail a faulted decision reports, whatever boundary presented the content. */
const GUARD_FAULT_DETAIL = 'the guard could not decide the content';

/**
 * Map one evaluation onto the engine's verdict.
 *
 * A `block` is a platform withhold, recorded with its winning rule. A `redact` is also a
 * withhold here: the boundary's contract is that the exact text it presented is the exact text
 * that becomes durable, so a substituted value would be content no one consented to.
 */
function verdictOf(
  evaluation: GuardEvaluation,
  presented: string,
  fields: readonly string[],
): CoordinationContentVerdict {
  const decision = evaluation.decision;
  const winning = decision.winningRule ?? decision.reasonCodes[0];
  // A decision that recorded only an infrastructure fault is not a denial: the settings read or
  // the ledger failed, nothing was judged, so the boundary keeps the content retryable.
  if (winning !== undefined && GUARD_FAULT_REASONS.includes(winning)) {
    return { kind: 'unavailable', detail: GUARD_FAULT_DETAIL };
  }
  if (decision.outcome !== 'allow') {
    return {
      kind: 'withhold',
      code: decision.winningRule ?? decision.reasonCodes[0] ?? 'blocked',
      detail: `the content was withheld under guard revision ${decision.settingsRevision}`,
      decisionId: decision.decisionId,
    };
  }
  // The decision stores the projection it admitted. A stored value that differs from the
  // candidate means the caller would publish words the decision never read, so it withholds.
  const admitted = evaluation.fields?.text;
  if (admitted !== presented) {
    return {
      kind: 'withhold',
      code: 'projection_mismatch',
      detail: `the admitted text differs from the candidate under guard revision ${decision.settingsRevision}`,
      decisionId: decision.decisionId,
    };
  }
  const projected = evaluation.fields?.subject;
  if (fields.some((field) => field.length > 0) && projected !== undefined && projected !== fields[0]) {
    return {
      kind: 'withhold',
      code: 'projection_mismatch',
      detail: 'the admitted subject differs from the consented subject',
      decisionId: decision.decisionId,
    };
  }
  return { kind: 'allow', decisionId: decision.decisionId };
}

/** The material terms of one send: the template identity and the words it renders. */
function materialTermsOf(input: CoordinationSendContentInput): readonly string[] {
  return [
    input.subject,
    input.question,
    input.templateId,
    input.templateVersion,
    input.questionId,
    input.questionVersion,
    input.destinationRef,
    input.merchantPrincipalRef,
    input.consentDigest,
    input.policyVersion,
  ].filter((value) => value.length > 0);
}

/**
 * The values a result delivers besides its body, decided with it in the same evaluation.
 *
 * The attribution and the outcome are what the customer reads alongside the answer, so they
 * are candidates in their own right: a decision that had to mask one of them authorizes
 * nothing.
 */
function publicationProjection(
  input: CoordinationPublicationContentInput,
  text: string,
): readonly { readonly key: string; readonly text: string; readonly exact: boolean }[] {
  const fields: { key: string; text: string; exact: boolean }[] = [
    { key: 'publication.body', text, exact: true },
    { key: 'publication.outcome', text: input.outcome, exact: true },
    { key: 'publication.reason', text: input.reason, exact: true },
  ];
  if (input.answer !== undefined) {
    fields.push({ key: 'publication.answer', text: input.answer, exact: true });
  }
  if (input.attribution !== undefined) {
    fields.push(
      { key: 'publication.attribution.merchant', text: input.attribution.merchantRef, exact: true },
      {
        key: 'publication.attribution.displayName',
        text: input.attribution.displayName,
        exact: true,
      },
      {
        key: 'publication.attribution.directoryVersion',
        text: input.attribution.directoryVersion,
        exact: true,
      },
    );
  }
  return fields;
}

export interface CoordinationContentGuardOptions {
  /** The one decision service the platform's content decisions are recorded by. */
  readonly service: GuardDecisionService;
  /** The configured synthetic proofs no channel content may carry. */
  readonly configuredProofs: readonly string[];
}

export function createCoordinationContentGuard(
  options: CoordinationContentGuardOptions,
): CoordinationContentGuardPort {
  const proofs = options.configuredProofs.filter((value) => value.length > 0);
  const isScopeRefusal = (error: unknown): boolean =>
    error instanceof TypeError && /coordination guard/.test(error.message);

  return {
    /**
     * The authenticated merchant reply, decided after correlation and before evidence.
     *
     * The body is the candidate and nothing else is kept: no projection is stored for an
     * inbound reply, the verdict is the only thing this returns, and the measured envelope
     * size is what the decision weighs, so a padded delivery is refused on its real size while
     * the decision covers exactly the text admitted.
     */
    async guardReplyWithin(
      scope: CoordinationScope,
      input: CoordinationReplyContentInput,
    ): Promise<CoordinationContentVerdict> {
      if (input.text.length === 0) {
        return { kind: 'withhold', code: 'empty_text', detail: 'the reply carried no body to check' };
      }
      const guardScope = guardScopeOf(scope);
      try {
        const revision = await activeRevisionOf(guardScope, input.companyId);
        const evaluation = await options.service.evaluateContentWithin(guardScope, {
          companyId: input.companyId,
          // Identity only: the intent and the inbox event key, never the body.
          logicalRequestId: scopedRequestId(
            input.companyId,
            input.caseId,
            coordinationReplyGuardRequestId(input.intentId, input.eventKey),
            revision,
          ),
          stage: 'intake',
          direction: 'inbound',
          channel: 'email',
          actor: { kind: 'provider' },
          evaluationSequence: 1,
          caseId: input.caseId,
          text: input.text,
          ...(input.envelopeBytes === undefined ? {} : { envelopeBytes: input.envelopeBytes }),
          ...(proofs.length === 0 ? {} : { configuredProofs: proofs }),
          // The only merchant name this answer may be attributed to, judged beside the body so a
          // name the guard would mask refuses the reply instead of entering evidence unchecked.
          projectionFields: [
            { key: 'merchantDisplayName', text: input.merchantDisplayName, exact: true },
          ],
        });
        return verdictOf(evaluation, input.text, []);
      } catch (error) {
        if (isScopeRefusal(error)) throw error;
        // The ledger or the key could not be used: nothing was decided, so the caller must not
        // treat the body as refused either. The engine records a retryable quarantine.
        return { kind: 'unavailable', detail: 'the guard could not decide the reply' };
      }
    },

    /**
     * The outgoing merchant message, at the final delivery claim.
     *
     * The subject and the question the customer consented to are the candidate, at
     * `effect_claim` under the outbound direction, with the material terms protected so a
     * substitution that would change the message is a refusal rather than a rewrite.
     */
    async guardSendWithin(
      scope: CoordinationScope,
      input: CoordinationSendContentInput,
    ): Promise<CoordinationContentVerdict> {
      const guardScope = guardScopeOf(scope);
      try {
        const revision = await activeRevisionOf(guardScope, input.companyId);
        const evaluation = await options.service.evaluateContentWithin(guardScope, {
          companyId: input.companyId,
          logicalRequestId: scopedRequestId(
            input.companyId,
            input.caseId,
            coordinationSendGuardRequestId(input.sendKey),
            revision,
          ),
          stage: 'effect_claim',
          direction: 'outbound',
          channel: 'email',
          actor: { kind: 'automation' },
          // The attempt is identity: a retry is decided again under the revision in force now.
          evaluationSequence: Math.max(1, input.attempt),
          caseId: input.caseId,
          text: input.question,
          subject: input.subject,
          // The terms the customer approved: a masked one changes what they agreed to.
          protectedTerms: materialTermsOf(input),
          ...(proofs.length === 0 ? {} : { configuredProofs: proofs }),
        });
        return verdictOf(evaluation, input.question, [input.subject]);
      } catch (error) {
        if (isScopeRefusal(error)) throw error;
        return { kind: 'unavailable', detail: 'the guard could not decide the outgoing message' };
      }
    },

    /**
     * The one customer-facing result, decided before the panel exposes it.
     *
     * The candidate is the exact text the customer would read — answer, attribution and the
     * reason the record carries — read under the case row lock the caller holds, with the
     * settings revision fenced first so a revision published concurrently cannot land between
     * the read and the decision. The revision joins the request id, which stays
     * content-independent: a tightened revision decides the result again instead of replaying
     * the earlier allow.
     */
    async guardPublicationWithin(
      scope: CoordinationScope,
      input: CoordinationPublicationContentInput,
    ): Promise<CoordinationContentVerdict> {
      const guardScope = guardScopeOf(scope);
      try {
        // activeRevisionOf fences, so a concurrent settings publication cannot land mid-read.
        const revision = await activeRevisionOf(guardScope, input.companyId);
        const text = renderedPublicationText(input);
        const evaluation = await options.service.evaluateContentWithin(guardScope, {
          companyId: input.companyId,
          logicalRequestId: scopedRequestId(
            input.companyId,
            input.caseId,
            coordinationPublicationGuardRequestId(input.resultId),
            revision,
          ),
          stage: 'preparation',
          direction: 'outbound',
          channel: 'web_chat',
          actor: { kind: 'automation' },
          evaluationSequence: 1,
          caseId: input.caseId,
          text,
          ...(proofs.length === 0 ? {} : { configuredProofs: proofs }),
          projectionFields: publicationProjection(input, text),
        });
        if (evaluation.decision.settingsRevision !== revision) {
          return {
            kind: 'withhold',
            code: 'revision_changed',
            detail: 'the guard settings changed while the result was decided',
            decisionId: evaluation.decision.decisionId,
          };
        }
        return verdictOf(evaluation, text, []);
      } catch (error) {
        if (isScopeRefusal(error)) throw error;
        return { kind: 'unavailable', detail: 'the guard could not decide the result' };
      }
    },
  };
}
