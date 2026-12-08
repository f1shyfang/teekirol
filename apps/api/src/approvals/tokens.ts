/**
 * Nest provider tokens for the approvals module.
 *
 * The module is registered by the integration owner with `ApprovalsModule.forRoot`,
 * which binds these tokens to the company-scoped operator session resolver, the policy
 * repository and the policy configurator.
 */

export const OPERATOR_SESSION_RESOLVER = 'teekirol.approvals.operatorSessionResolver';
export const POLICY_REPOSITORY = 'teekirol.approvals.policyRepository';
export const POLICY_CONFIGURATOR = 'teekirol.approvals.policyConfigurator';
