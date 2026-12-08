import { WORKFLOW_ACTION, WORKFLOW_RESOURCE_TYPE, uuidSchema } from '@teekirol/shared-types';
import type { ActionKind, Workflow } from '@teekirol/shared-types';

import type { ResourceBinding } from './types.js';

/**
 * The parameter that names the exact resource each workflow writes to.
 *
 * A typed workflow request carries the resource id in its parameters. Matching the
 * verification scope on resource *type* alone is not enough: a verification issued for
 * booking A would otherwise authorise a write to booking B.
 */
export const WORKFLOW_RESOURCE_PARAMETER: Readonly<Record<Workflow, string>> = {
  update_booking: 'bookingId',
  issue_refund: 'paymentId',
  replace_card: 'cardId',
  verify_identity: 'caseId',
};

/**
 * Read the exact resource identity out of a typed workflow request and check it agrees
 * with the action being taken. Fails closed on a missing, malformed or absent parameter.
 */
export function bindWorkflowResource(
  workflow: Workflow,
  action: ActionKind,
  parameters: Readonly<Record<string, unknown>>,
): ResourceBinding {
  const expectedAction = WORKFLOW_ACTION[workflow];
  if (action !== expectedAction) {
    return { kind: 'invalid', detail: `the ${workflow} workflow performs ${expectedAction}, not ${action}` };
  }

  const parameter = WORKFLOW_RESOURCE_PARAMETER[workflow];
  const parsed = uuidSchema.safeParse(parameters[parameter]);
  if (!parsed.success) {
    return { kind: 'invalid', detail: `the ${workflow} parameters carry no uuid ${parameter}` };
  }

  return {
    kind: 'bound',
    workflow,
    action,
    resourceType: WORKFLOW_RESOURCE_TYPE[workflow],
    resourceId: parsed.data,
  };
}
