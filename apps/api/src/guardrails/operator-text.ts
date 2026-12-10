import type { OperatorTextGuard } from '../handoffs/domain/ports.js';
import type { WebContentGate } from './content-gate.js';

/**
 * The guard for operator free text.
 *
 * Operator notes are stored on the case and later shown to operators, and a stored case can
 * carry text written before the current revision — a handoff next step, a customer request,
 * an approval note, a connector status detail. Both directions therefore go through the one
 * content gate:
 *
 * - a note is decided under the current revision *after* the operator's authorization and
 *   before anything durable holds it, so a refused note leaves no raw row and no raw audit
 *   detail;
 * - a projected value is decided again when it is read, which records a `legacy_projection`
 *   decision instead of trusting the revision it was written under. Historical rows are never
 *   rewritten.
 *
 * A refusal carries fixed copy. Nothing from the refused text is returned, recorded in the
 * refusal, or logged.
 */

/** A bound, content-free stand-in for a withheld value. */
export const OPERATOR_WITHHELD_TEXT = 'Withheld under the current content policy.';

export function createOperatorTextGuard(options: { readonly gate: WebContentGate }): OperatorTextGuard {
  return {
    async review(input) {
      const verdict = await options.gate.reviewMaterialized({
        companyId: input.companyId,
        // The gate scopes a materialized value by company and field; the field key already
        // names the case and the record, so the operator console is its own delivery scope.
        sessionId: `operator:${input.caseId}`,
        fieldKey: input.fieldKey,
        text: input.text,
        direction: 'outbound',
        at: input.at,
        ...(input.caseId === undefined ? {} : { caseId: input.caseId }),
      });

      if (verdict.kind === 'unavailable') {
        // A guard fault is not a decision. Nothing is written and nothing is shown, and the
        // caller reports a retryable failure rather than an unchecked value.
        return {
          kind: 'refuse',
          code: 'guard_decision_unavailable',
          detail: 'The value could not be checked just now. Try again.',
        };
      }
      if (verdict.kind === 'withhold') {
        return { kind: 'refuse', code: verdict.reason.code, detail: verdict.reason.detail };
      }
      // A masked value is acceptable only where masking does not change what it names: a note
      // can be stored with the personal detail removed, a reference or a status cannot.
      if (verdict.redacted && input.exact === true) {
        return {
          kind: 'refuse',
          code: 'redaction_changed_meaning',
          detail: 'That value would lose a detail we need. Re-enter it.',
        };
      }
      return { kind: 'keep', text: verdict.text, redacted: verdict.redacted };
    },
  };
}
