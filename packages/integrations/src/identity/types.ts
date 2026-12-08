import type { ChannelAddress, Verification, Workflow } from '@teekirol/shared-types';

/**
 * Boundary between the case/identity runtime and whichever verification provider the
 * pilot chooses.
 *
 * The runtime never stores or returns a challenge response, a one-time code or a
 * document image. It sends the response to the provider once and records only the
 * verdict, the attempt count and the failure reason described by `verificationSchema`.
 *
 * Result semantics:
 * - `matched` proves the subject answered the challenge. It is the only status that may
 *   lead to `verification.status = "succeeded"`.
 * - `mismatched` is a definitive wrong answer. It consumes one attempt.
 * - `unknown` means the provider did not report a verdict (timeout or transport). It is
 *   not a rejection, consumes no attempt and authorises nothing.
 * - `unavailable` means the provider could not be reached or refused the request. It
 *   consumes no attempt and authorises nothing.
 */
export type VerificationLevel = Verification['level'];
export type VerificationScope = Verification['scope'];

/** Verification factor, independent of the provider that implements it. */
export type VerificationFactor = 'sms_otp' | 'email_otp' | 'voice_otp' | 'document' | 'operator_assisted';

export type VerificationProviderErrorCode =
  | 'challenge_unknown'
  | 'challenge_expired'
  | 'delivery_failed'
  | 'invalid_request'
  | 'provider_unavailable';

export interface VerificationProviderError {
  readonly code: VerificationProviderErrorCode;
  readonly detail: string;
  readonly retryable: boolean;
}

/**
 * Correlation context for one provider call. It mirrors `ConnectorContext` in
 * `@teekirol/shared-types` for the fields the shared contract already defines, and adds
 * the verification id. It never carries a response value or a provider secret.
 */
export interface VerificationConnectorContext {
  readonly companyId: string;
  readonly caseId: string;
  readonly verificationId: string;
  readonly correlationId: string;
}

export interface StartChallengeCommand {
  readonly companyId: string;
  readonly caseId: string;
  readonly verificationId: string;
  readonly subjectActorId: string;
  readonly workflow: Workflow;
  readonly level: VerificationLevel;
  readonly factor: VerificationFactor;
  readonly scope: VerificationScope;
  /**
   * Where the provider delivers the challenge. The caller resolves this from the
   * company's record for the subject, never from the address that presented the request.
   */
  readonly deliveryAddress: ChannelAddress;
  readonly expiresAt: string;
}

export type StartChallengeResult =
  | {
      readonly status: 'started';
      /** Opaque provider reference. Never a response value. */
      readonly challengeHandle: string;
      /** Masked destination for the customer-facing message, for example `+61***678`. */
      readonly deliveryHint: string;
      readonly observedAt: string;
    }
  | { readonly status: 'rejected'; readonly error: VerificationProviderError; readonly observedAt: string }
  | { readonly status: 'unavailable'; readonly error: VerificationProviderError; readonly observedAt: string };

export interface CheckChallengeCommand {
  readonly companyId: string;
  readonly caseId: string;
  readonly verificationId: string;
  readonly challengeHandle: string;
  /** The response supplied by the customer. Never persisted, logged, traced or echoed. */
  readonly response: string;
  readonly attemptedAt: string;
}

export type CheckChallengeResult =
  | { readonly status: 'matched'; readonly observedAt: string }
  | { readonly status: 'mismatched'; readonly observedAt: string }
  | { readonly status: 'unavailable'; readonly error: VerificationProviderError; readonly observedAt: string }
  | { readonly status: 'unknown'; readonly reason: 'timeout' | 'transport'; readonly observedAt: string };

export interface CancelChallengeCommand {
  readonly companyId: string;
  readonly verificationId: string;
  readonly challengeHandle: string;
  readonly reason: 'abandoned' | 'expired' | 'superseded';
}

/**
 * One provider adapter. Provider selection is a pilot decision: the runtime depends on
 * this interface only, and chooses the implementation in the composition root (never
 * through an environment variable inside the runtime).
 */
export interface VerificationProvider {
  readonly connectorId: string;
  /** `fixture` adapters are scenario data and may not be wired outside tests or fixtures. */
  readonly adapter: 'fixture' | 'live';
  startChallenge(
    command: StartChallengeCommand,
    context: VerificationConnectorContext,
  ): Promise<StartChallengeResult>;
  checkChallenge(
    command: CheckChallengeCommand,
    context: VerificationConnectorContext,
  ): Promise<CheckChallengeResult>;
  cancelChallenge?(command: CancelChallengeCommand, context: VerificationConnectorContext): Promise<void>;
}
