import type { ConnectorContext } from '@teekirol/shared-types';

import type { CardReplacementExecuteContext } from '../../connector.js';
import { CARD_REPLACEMENT_FIXTURE } from '../../fixtures.js';
import type { CardReplacementFixtureScope } from '../../fixtures.js';
import type {
  CardReplacementExecuteRequest,
  CardReplacementQuote,
  CardReplacementReadRequest,
  CardReplacementSelection,
} from '../../types.js';

/** The two fixture cardholders: A in one company, B in another. */
export const cardholderA = CARD_REPLACEMENT_FIXTURE.scopes[0];
export const cardholderB = CARD_REPLACEMENT_FIXTURE.scopes[1];

export const FIXED_NOW = '2026-03-04T02:30:00.000Z';

export interface ScenarioClock {
  readonly clock: () => string;
  advance(minutes: number): void;
}

/** A clock the test moves, so quote expiry is decided by the test rather than the wall. */
export function scenarioClock(start: string = FIXED_NOW): ScenarioClock {
  let current = start;
  return {
    clock: () => current,
    advance(minutes: number) {
      current = new Date(Date.parse(current) + minutes * 60_000).toISOString();
    },
  };
}

export function contextFor(
  scope: CardReplacementFixtureScope,
  correlationId = 'card-replacement-test',
): ConnectorContext {
  return { companyId: scope.companyId, caseId: scope.caseId, correlationId };
}

export function executeContextFor(
  scope: CardReplacementFixtureScope,
  operationKey = 'card.replace-case-0001',
): CardReplacementExecuteContext {
  return { ...contextFor(scope), operationKey };
}

/** The default selection: cardholder A's 4242 card, the approved home address, lost card. */
export function selectionA(overrides: Partial<CardReplacementSelection> = {}): CardReplacementSelection {
  return {
    cardRef: 'card_fx_a_4242',
    addressRef: 'addr_fx_a_home',
    reason: 'lost',
    ...overrides,
  };
}

export function readRequestFor(
  scope: CardReplacementFixtureScope,
  selection?: CardReplacementSelection,
): CardReplacementReadRequest {
  return selection === undefined ? { accountRef: scope.accountRef } : { accountRef: scope.accountRef, selection };
}

export function executeRequestFor(
  quote: CardReplacementQuote,
  overrides: Partial<CardReplacementExecuteRequest> = {},
): CardReplacementExecuteRequest {
  return {
    quoteId: quote.quoteId,
    parameters: quote.parameters,
    parametersDigest: quote.parametersDigest,
    ...overrides,
  };
}
