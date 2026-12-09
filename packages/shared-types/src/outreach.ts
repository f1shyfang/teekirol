import { z } from 'zod';

import { parametersDigest } from './digest.js';
import { digestSchema, policyVersionSchema, shortTextSchema, timestampSchema, uuidSchema } from './primitives.js';
import { contractVersionSchema } from './version.js';

/**
 * Outreach to one directory party on a service case.
 *
 * The first slice is one fixed flow: a verified customer on an open booking chat asks
 * whether a fixture merchant offers step-free entry, the server proposes contacting one
 * named directory merchant, and the customer consents to *that* message. Nothing here is
 * free-form. The question, the channel, the permitted fields and the plan template are
 * constants, the recipient is a directory reference, and the consent digest binds the
 * exact terms the customer approved.
 *
 * Contact details stay behind directory references: a consent, delivery intent or piece
 * of evidence names `directoryVersion` + `merchantRef`, never an address. The directory
 * resolves the address at dispatch, so changing the destination invalidates the consent.
 */

/** Opaque, stable reference: directory entries, destinations, provider accounts, threads. */
export const outreachRefSchema = z.string().regex(/^[A-Za-z0-9_.:-]{3,120}$/);

/** A directory version is a dated release, so it can be frozen and compared. */
export const outreachDirectoryVersionSchema = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$/);

/** The one channel this slice can reach an outside party on. */
export const outreachChannelSchema = z.literal('email');

/**
 * The only session value this slice may store.
 *
 * Consent is bound to a one-way binding of the chat session, never to the session id or a
 * bearer: the record can show which conversation granted a grant, cannot be replayed as a
 * credential and cannot be turned back into a cookie value.
 */
export const outreachSessionBindingSchema = z.string().regex(/^sb:[a-f0-9]{64}$/);

/** The narrow answer vocabulary an outside party may be interpreted as returning. */
export const outreachAnswerSchema = z.enum(['yes', 'no', 'unknown']);

export type OutreachAnswer = z.infer<typeof outreachAnswerSchema>;

/**
 * The exact generic question. It names no customer, booking, disability detail or
 * appointment time, so consent to it discloses nothing about the case.
 */
export const OUTREACH_QUESTION = {
  questionId: 'step-free-entry',
  version: '1.0.0',
  text: 'Do you offer step-free entry?',
} as const;

/** The fixed subject line; the body is exactly the question above. */
export const OUTREACH_MESSAGE_SUBJECT = 'Step-free entry question';

/** The only purpose this slice authorises. */
export const OUTREACH_PURPOSE = 'merchant.inquiry.step-free-entry';

/** What the outbound message may contain, and nothing else. */
export const OUTREACH_PERMITTED_FIELDS = ['subject', 'question', 'reply_handle'] as const;

export type OutreachPermittedField = (typeof OUTREACH_PERMITTED_FIELDS)[number];

/**
 * The declared graph of the one template this slice may instantiate.
 *
 * The graph is code, not data: it names the two steps by key, their roles, what each step
 * may depend on and its bounded attempts. `OUTREACH_PLAN_TEMPLATE` is built from it, so the
 * template cannot drift from the declaration, and freezing a run means copying these keys
 * and their declared pair onto the run's steps.
 */
export const OUTREACH_STEP_GRAPH = [
  { stepKey: 'contact-merchant', role: 'outreach', dependsOn: [] as readonly string[], maxAttempts: 3 },
  { stepKey: 'interpret-reply', role: 'evidence', dependsOn: ['contact-merchant'] as readonly string[], maxAttempts: 2 },
] as const;

const ROLE_CAPABILITY = {
  outreach: 'outreach.send',
  evidence: 'evidence.interpret',
} as const;

const ROLE_PROJECTION = {
  outreach: 'task.outreach',
  evidence: 'task.evidence',
} as const;

const ROLE_OUTPUT = {
  outreach: 'outreach.delivery',
  evidence: 'outreach.publication',
} as const;

/**
 * The versioned plan template this slice can instantiate.
 *
 * The template is frozen on creation, has exactly two children at depth one, one
 * recipient, one logical send, bounded attempts and a finite deadline.
 * `outreach.merchant-question/1.0.0` is the only template the coordinator accepts.
 */
export const OUTREACH_PLAN_TEMPLATE = {
  templateId: 'outreach.merchant-question',
  version: '1.0.0',
  maxDepth: 1,
  maxRecipients: 1,
  maxSends: 1,
  tasks: OUTREACH_STEP_GRAPH.map((step) => ({
    stepKey: step.stepKey,
    role: step.role as 'outreach' | 'evidence',
    capability: ROLE_CAPABILITY[step.role],
    dependsOn: [...step.dependsOn],
    maxAttempts: step.maxAttempts,
    projection: ROLE_PROJECTION[step.role],
    output: ROLE_OUTPUT[step.role],
  })),
  completion: 'one attributed answer or one explicit inconclusive outcome',
} as const;

export type OutreachTaskRole = 'outreach' | 'evidence';
export type OutreachCapability = 'outreach.send' | 'evidence.interpret';

/** The directory entry a dispatch resolves: a fixture merchant, not a live contact. */
export const outreachDirectoryEntrySchema = z
  .object({
    directoryId: outreachRefSchema,
    directoryVersion: outreachDirectoryVersionSchema,
    merchantRef: outreachRefSchema,
    displayName: shortTextSchema,
    channel: outreachChannelSchema,
    /** Reference the directory resolves to an address; never the address itself. */
    destinationRef: outreachRefSchema,
    /** Only a sandbox-authenticated merchant identity may answer in this slice. */
    merchantPrincipalRef: outreachRefSchema,
    verification: z.literal('sandbox_verified'),
  })
  .strict();

export type OutreachDirectoryEntry = z.infer<typeof outreachDirectoryEntrySchema>;

/** A versioned directory release. Grants freeze `version`, so a new release re-gates. */
export const outreachDirectorySchema = z
  .object({
    contractVersion: contractVersionSchema,
    directoryId: outreachRefSchema,
    version: outreachDirectoryVersionSchema,
    channel: outreachChannelSchema,
    entries: z.array(outreachDirectoryEntrySchema).min(1).max(50),
  })
  .strict();

export type OutreachDirectory = z.infer<typeof outreachDirectorySchema>;

/**
 * The exact terms a customer is asked to approve.
 *
 * This object is what the server displays and what the digest covers, so a changed
 * recipient, question, subject, principal, destination, version, policy or expiry cannot
 * reuse an existing consent. `destinationDigest` binds the address the directory resolved
 * at proposal time, so remapping `destinationRef` to another address under the same
 * reference is a block rather than a quietly redirected message; the address itself is
 * never stored.
 */
export const outreachConsentTermsSchema = z
  .object({
    templateId: outreachRefSchema,
    templateVersion: z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+$/),
    questionId: outreachRefSchema,
    questionVersion: z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+$/),
    /** The exact question text, so the displayed message and the digest cannot drift. */
    question: z.string().min(1).max(400),
    /** The exact subject line, frozen with the body. */
    subject: z.literal(OUTREACH_MESSAGE_SUBJECT),
    channel: outreachChannelSchema,
    purpose: z.literal(OUTREACH_PURPOSE),
    directoryId: outreachRefSchema,
    directoryVersion: outreachDirectoryVersionSchema,
    merchantRef: outreachRefSchema,
    merchantDisplayName: shortTextSchema,
    /** The sandbox merchant identity that is allowed to answer this message. */
    merchantPrincipalRef: outreachRefSchema,
    destinationRef: outreachRefSchema,
    /** Digest of the address `destinationRef` resolved to; the address is not stored. */
    destinationDigest: digestSchema,
    permittedFields: z.array(z.enum(OUTREACH_PERMITTED_FIELDS)).min(1).max(3),
    policyVersion: policyVersionSchema,
    /** Consent, and the grant, stop being usable at this instant. */
    expiresAt: timestampSchema,
  })
  .strict();

export type OutreachConsentTerms = z.infer<typeof outreachConsentTermsSchema>;

/**
 * sha256 over the canonical terms: the digest a customer approves and a dispatch must
 * still match.
 *
 * It covers the exact subject and question text, the merchant principal, the recipient
 * reference and the digest of the address that reference resolved to, the directory
 * release, the permitted fields, the policy release and the expiry. Contact-detail drift,
 * a different respondent or a changed subject is therefore a different digest rather than
 * a silently reused grant.
 */
export function outreachConsentDigest(terms: OutreachConsentTerms): string {
  return parametersDigest({
    templateId: terms.templateId,
    templateVersion: terms.templateVersion,
    questionId: terms.questionId,
    questionVersion: terms.questionVersion,
    question: terms.question,
    subject: terms.subject,
    channel: terms.channel,
    purpose: terms.purpose,
    directoryId: terms.directoryId,
    directoryVersion: terms.directoryVersion,
    merchantRef: terms.merchantRef,
    merchantDisplayName: terms.merchantDisplayName,
    merchantPrincipalRef: terms.merchantPrincipalRef,
    destinationRef: terms.destinationRef,
    destinationDigest: terms.destinationDigest,
    permittedFields: [...terms.permittedFields].sort(),
    policyVersion: terms.policyVersion,
    expiresAt: terms.expiresAt,
  });
}

/** The exact outbound message the consent authorises, including its subject. */
export function outreachMessage(terms: OutreachConsentTerms): { subject: string; body: string } {
  return { subject: terms.subject, body: terms.question };
}

/**
 * The digest of the address a directory reference resolved to.
 *
 * Only the digest is persisted, so the approved destination is reproducible without
 * keeping an address, and a remapped reference re-gates instead of sending elsewhere.
 */
export function outreachDestinationDigest(destination: { destinationRef: string; address: string }): string {
  return parametersDigest({ destinationRef: destination.destinationRef, address: destination.address });
}

export const outreachConsentStatusSchema = z.enum([
  'proposed',
  'active',
  'revoked',
  'declined',
  'expired',
]);

export type OutreachConsentStatus = z.infer<typeof outreachConsentStatusSchema>;

/**
 * One consent record: the server-generated proposal, the customer's affirmative consent
 * and any later revocation.
 *
 * `proposalId` is generated by the server before the customer sees anything, and
 * `requestId` is the customer request that asked for it, so a retried request resolves to
 * the proposal it already produced. The row only becomes `active` when the authenticated
 * customer's affirmative action arrives with the same digest; a declined, expired or
 * revoked consent authorises no dispatch.
 */
export const outreachConsentSchema = z
  .object({
    contractVersion: contractVersionSchema,
    grantId: uuidSchema,
    proposalId: uuidSchema,
    companyId: uuidSchema,
    caseId: uuidSchema,
    /** The initiating customer request this proposal answers. */
    requestId: shortTextSchema,
    terms: outreachConsentTermsSchema,
    consentDigest: digestSchema,
    proposedAt: timestampSchema,
    status: outreachConsentStatusSchema,
    /** The authenticated customer who consented. Absent until consent is given. */
    grantedBy: z
      .object({ actorId: uuidSchema, kind: z.literal('customer') })
      .strict()
      .optional(),
    /** The one-way binding of the case session the consent was given in. */
    sessionBinding: outreachSessionBindingSchema.optional(),
    verificationId: uuidSchema.optional(),
    consentedAt: timestampSchema.optional(),
    revokedAt: timestampSchema.optional(),
    revocationReason: shortTextSchema.optional(),
  })
  .strict();

export type OutreachConsent = z.infer<typeof outreachConsentSchema>;

/** The repository writes one consent row and transitions it conditionally. */
export interface RecordOutreachProposalInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly proposalId: string;
  /** The initiating customer request; (company, case, requestId) is unique. */
  readonly requestId: string;
  readonly terms: OutreachConsentTerms;
  readonly consentDigest: string;
  readonly proposedAt: string;
}

export interface RecordOutreachConsentInput {
  readonly companyId: string;
  readonly proposalId: string;
  readonly consentDigest: string;
  readonly actorId: string;
  readonly sessionBinding: string;
  readonly verificationId: string;
  readonly consentedAt: string;
}

export type OutreachConsentOutcome =
  | { readonly kind: 'recorded'; readonly consent: OutreachConsent }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'already_consented'; readonly consent: OutreachConsent }
  | { readonly kind: 'digest_mismatch'; readonly consentDigest: string }
  | { readonly kind: 'not_open'; readonly status: OutreachConsentStatus };

/**
 * Consent storage.
 *
 * `recordProposal` is unique on (companyId, proposalId) and on
 * (companyId, caseId, requestId): a retried customer request resolves to the proposal it
 * already produced, and the same request with different terms is a conflict.
 * `recordConsent` must be one conditional update that only matches a `proposed` row with
 * the approved digest, so two browser tabs cannot grant twice and a changed question
 * cannot be consented to under an old digest.
 */
export interface OutreachConsentRepository {
  recordProposal(input: RecordOutreachProposalInput): Promise<OutreachConsent>;
  recordConsent(input: RecordOutreachConsentInput): Promise<OutreachConsentOutcome>;
  /** A declined proposal never becomes a grant. */
  decline(input: {
    readonly companyId: string;
    readonly proposalId: string;
    readonly declinedAt: string;
    readonly reason: string;
  }): Promise<OutreachConsentOutcome>;
  /** Revocation stops future disclosure; a message already dispatched cannot be recalled. */
  revoke(input: {
    readonly companyId: string;
    readonly proposalId: string;
    readonly revokedAt: string;
    readonly reason: string;
  }): Promise<OutreachConsentOutcome>;
  /** Expire every proposal or grant whose expiry passed. Returns the count changed. */
  expire(input: { readonly companyId: string; readonly now: string }): Promise<number>;
  findById(companyId: string, grantId: string): Promise<OutreachConsent | null>;
  findByProposal(companyId: string, proposalId: string): Promise<OutreachConsent | null>;
  /** The proposal one initiating customer request produced, if it produced one. */
  findByRequest(companyId: string, caseId: string, requestId: string): Promise<OutreachConsent | null>;
  findForCase(companyId: string, caseId: string): Promise<OutreachConsent | null>;
}
