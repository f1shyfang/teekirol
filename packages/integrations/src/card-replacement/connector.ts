import type {
  ActionKind,
  ConnectorContext,
  ConnectorExecutionResult,
  ConnectorLookupResult,
  ConnectorReadResult,
  ExecuteConnector,
  OperationLookupConnector,
  ReadConnector,
  Workflow,
} from '@teekirol/shared-types';

import type {
  CardReplacementExecuteRequest,
  CardReplacementReadModel,
  CardReplacementReadRequest,
  CardReplacementReceipt,
} from './types.js';

/**
 * The port the coordinator (J) and the execution engine (E) use for `replace_card`.
 *
 * It is composed from the connector interfaces in `@teekirol/shared-types`, so an adapter
 * cannot invent a different result shape: a read returns `ok` or `failed`, an execution
 * returns `confirmed`, `rejected`, `failed` or `unknown`, and a lookup resolves an unknown
 * outcome. An adapter for a real issuer implements exactly these three methods.
 */

export const CARD_REPLACEMENT_WORKFLOW = 'replace_card' satisfies Workflow;
export const CARD_REPLACEMENT_ACTION = 'card.replace' satisfies ActionKind;

export type CardReplacementReadResult = ConnectorReadResult<CardReplacementReadModel>;
export type CardReplacementExecutionResult = ConnectorExecutionResult<CardReplacementReceipt>;
export type CardReplacementLookupResult = ConnectorLookupResult;

/**
 * What an issuer adapter must state about its own behaviour.
 *
 * Both flags are the adapter's claim about the provider, and neither can be assumed:
 * `idempotentWrite` decides whether a repeat of the same operation key can be sent again,
 * and `lookupSupported` decides whether a timed-out write can be reconciled instead of
 * left pending for a human.
 */
export interface CardReplacementConnectorGuarantees {
  /** True when the provider deduplicates a repeated operation key. */
  readonly idempotentWrite: boolean;
  /** True when the provider can report the outcome of an operation key. */
  readonly lookupSupported: boolean;
}

export interface CardReplacementConnector
  extends ReadConnector<CardReplacementReadRequest, CardReplacementReadModel>,
    ExecuteConnector<CardReplacementExecuteRequest, CardReplacementReceipt>,
    OperationLookupConnector {
  readonly connectorId: string;
  readonly guarantees: CardReplacementConnectorGuarantees;
}

/** The context `execute` receives: the shared context plus the mandatory operation key. */
export type CardReplacementExecuteContext = ConnectorContext & { readonly operationKey: string };

/**
 * What a refusal means for the coordinator.
 *
 * `retry_allowed` — the request did not reach a write and the same operation key may be
 * sent again. `proposal_required` — the confirmed parameters, scope or quote no longer
 * describe what can be written, so a new read, proposal and confirmation are needed.
 * `reconciliation_required` — the write may have been applied; look it up by operation key
 * before anything else. The authoritative decision remains `planOperationRetry` in
 * `@teekirol/shared-types`; this table only describes the connector's own codes.
 */
export type CardReplacementErrorDisposition =
  | 'retry_allowed'
  | 'proposal_required'
  | 'reconciliation_required';

interface CardReplacementErrorDefinition {
  readonly code: string;
  readonly disposition: CardReplacementErrorDisposition;
  readonly description: string;
}

/** Error codes this package emits, with the coordinator action each implies. */
export const CARD_REPLACEMENT_ERROR_CODES: readonly CardReplacementErrorDefinition[] = [
  {
    code: 'scope_not_authorised',
    disposition: 'proposal_required',
    description: 'the request is not for a case and company this connector is scoped to',
  },
  {
    code: 'account_not_authorised',
    disposition: 'proposal_required',
    description: 'the account in the request is not the account this scope authorises',
  },
  {
    code: 'card_not_authorised',
    disposition: 'proposal_required',
    description: 'the card in the request does not belong to the authorised account',
  },
  {
    code: 'card_selection_mismatch',
    disposition: 'proposal_required',
    description: 'the mask shown to the customer does not identify the selected card',
  },
  {
    code: 'card_not_replaceable',
    disposition: 'proposal_required',
    description: 'the issuer reports the selected card as cancelled or otherwise not replaceable',
  },
  {
    code: 'address_not_approved',
    disposition: 'proposal_required',
    description: 'the destination reference is not an approved address for this account',
  },
  {
    code: 'secret_in_parameters',
    disposition: 'proposal_required',
    description: 'the request carried a verification secret or a full card number',
  },
  {
    code: 'unmasked_card_reference',
    disposition: 'proposal_required',
    description: 'the card reference was not a display mask',
  },
  {
    code: 'parameters_digest_mismatch',
    disposition: 'proposal_required',
    description: 'the supplied digest does not match the parameters it is meant to bind',
  },
  {
    code: 'unknown_quote',
    disposition: 'proposal_required',
    description: 'the quote was never issued, or belongs to another scope',
  },
  {
    code: 'quote_parameters_mismatch',
    disposition: 'proposal_required',
    description: 'the executed parameters differ from the parameters the quote was priced for',
  },
  {
    code: 'quote_expired',
    disposition: 'proposal_required',
    description: 'the quote is past the validity the issuer gave it',
  },
  {
    code: 'quote_superseded',
    disposition: 'proposal_required',
    description: 'the fee or an effect changed after the quote was shown to the customer',
  },
  {
    code: 'invalid_request',
    disposition: 'proposal_required',
    description: 'the request was not a valid card replacement call',
  },
  {
    code: 'gateway_timeout',
    disposition: 'reconciliation_required',
    description: 'no response arrived; the write may have been applied',
  },
  {
    code: 'transport_failure',
    disposition: 'reconciliation_required',
    description: 'the connection failed after dispatch; the write may have been applied',
  },
  {
    code: 'lookup_not_supported',
    disposition: 'reconciliation_required',
    description: 'the provider cannot report the outcome of an operation key',
  },
  {
    code: 'lookup_unavailable',
    disposition: 'reconciliation_required',
    description: 'the lookup itself failed, so the outcome is still unknown',
  },
];

const ERROR_DISPOSITIONS = new Map(CARD_REPLACEMENT_ERROR_CODES.map((entry) => [entry.code, entry.disposition]));

/**
 * The coordinator action implied by a connector error code. Codes an issuer adapter adds
 * for its own refusals are treated as `proposal_required`, because a rejection never
 * authorises a repeat of the same write.
 */
export function cardReplacementErrorDisposition(code: string): CardReplacementErrorDisposition {
  return ERROR_DISPOSITIONS.get(code) ?? 'proposal_required';
}

/** True when the connector could report the outcome of an operation key. */
export function canLookUpCardReplacement(
  guarantees: CardReplacementConnectorGuarantees,
): boolean {
  return guarantees.lookupSupported;
}
