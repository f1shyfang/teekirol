import type { ActionProposal, PolicyDecision } from '@teekirol/shared-types';

import { compareText } from './deterministic.js';
import { resolveEscalationDestination, type EscalationResolution } from './escalation.js';
import { evaluatePolicyDecision, type PolicyEvaluationRequest } from './evaluator.js';
import type { CompanyPolicyDocument } from './types.js';
import { assertValidPolicyDocument } from './validation.js';

/**
 * Policy storage and evaluation entry points.
 *
 * `PolicyRepository` is the port a persistence implementation satisfies. Documents are
 * validated on the way in and on the way out, so a hand-edited row cannot reach the
 * evaluator. `PolicyRegistry` is the small service the API and execution layers use:
 * read the company's documents for an action, evaluate a proposal, resolve where an
 * escalation goes.
 */

export interface PolicyRepository {
  listPolicies(companyId: string): Promise<readonly CompanyPolicyDocument[]>;
  getPolicy(companyId: string, policyId: string): Promise<CompanyPolicyDocument | null>;
}

export interface MutablePolicyRepository extends PolicyRepository {
  savePolicy(document: CompanyPolicyDocument): Promise<CompanyPolicyDocument>;
}

/** In-memory policy store for tests and local development. Not durable. */
export class InMemoryPolicyRepository implements MutablePolicyRepository {
  private readonly documents = new Map<string, Map<string, CompanyPolicyDocument>>();

  async listPolicies(companyId: string): Promise<readonly CompanyPolicyDocument[]> {
    const company = this.documents.get(companyId);
    if (company === undefined) return [];
    return [...company.values()]
      .map((document) => assertValidPolicyDocument(document))
      .sort((left, right) => compareText(left.policyId, right.policyId));
  }

  async getPolicy(companyId: string, policyId: string): Promise<CompanyPolicyDocument | null> {
    const document = this.documents.get(companyId)?.get(policyId);
    return document === undefined ? null : assertValidPolicyDocument(document);
  }

  async savePolicy(document: CompanyPolicyDocument): Promise<CompanyPolicyDocument> {
    const validated = assertValidPolicyDocument(document);
    const company = this.documents.get(validated.companyId) ?? new Map<string, CompanyPolicyDocument>();
    company.set(validated.policyId, validated);
    this.documents.set(validated.companyId, company);
    return validated;
  }
}

export interface EvaluateProposalInput {
  readonly proposal: ActionProposal;
  readonly now: string;
  readonly region?: string;
}

export interface ResolveEscalationInput {
  readonly companyId: string;
  readonly decision: PolicyDecision;
  readonly now: string;
  readonly region?: string;
}

/**
 * Reads a company's documents and evaluates proposals against them.
 *
 * Evaluation itself is pure (`evaluatePolicyDecision`); the registry only supplies the
 * documents. Company scoping is enforced twice: documents are read by company, and the
 * evaluator throws if any document belongs to another company.
 */
export class PolicyRegistry {
  constructor(private readonly repository: PolicyRepository) {}

  async documentsFor(companyId: string, action?: ActionProposal['action']): Promise<readonly CompanyPolicyDocument[]> {
    const documents = await this.repository.listPolicies(companyId);
    if (action === undefined) return documents;
    return documents.filter((document) => document.scope.actions.includes(action));
  }

  async evaluateProposal(input: EvaluateProposalInput): Promise<PolicyDecision> {
    const documents = await this.documentsFor(input.proposal.companyId, input.proposal.action);
    const request: PolicyEvaluationRequest = {
      proposal: input.proposal,
      documents,
      now: input.now,
      ...(input.region === undefined ? {} : { region: input.region }),
    };
    return evaluatePolicyDecision(request);
  }

  async resolveEscalation(input: ResolveEscalationInput): Promise<EscalationResolution> {
    const documents = await this.repository.listPolicies(input.companyId);
    return resolveEscalationDestination({
      documents,
      decision: input.decision,
      now: input.now,
      ...(input.region === undefined ? {} : { region: input.region }),
    });
  }
}
