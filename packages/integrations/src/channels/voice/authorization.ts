import { parseSignatureHeaders } from './signature.js';
import type {
  CallbackSignatureVerifier,
  ProvisionedVoiceNumber,
  ProvisionedVoiceNumberDirectory,
  VoiceCallbackAuthorization,
  VoiceCallbackRequest,
  VoiceNumberCredential,
  VoiceProviderEvent,
} from './types.js';

/**
 * Authorises a telephony callback for one provisioned Australian number.
 *
 * The checks are operator-independent and scoped: a callback is accepted because the
 * provider signed it with the credential of the number that was dialled, not because
 * an operator session, a shared API key or a case owner exists. There is no global
 * secret and no fallback to "any provisioned number", so authorising a callback for
 * one company can never authorise anything for another.
 *
 * Order matters. The body is parsed first only to find which number was dialled; the
 * parse is untrusted until the signature has been checked, and no record is written
 * before then.
 */

/** Five minutes: enough for provider retries, short enough to bound a replay. */
export const DEFAULT_MAX_CLOCK_SKEW_SECONDS = 300;

export interface AuthorizeVoiceCallbackOptions {
  readonly request: VoiceCallbackRequest;
  readonly event: VoiceProviderEvent;
  readonly number: ProvisionedVoiceNumber;
  readonly verifier: CallbackSignatureVerifier;
  readonly maxClockSkewSeconds?: number;
}

function rejection(
  reason: Extract<VoiceCallbackAuthorization, { kind: 'rejected' }>['reason'],
  detail: string,
): VoiceCallbackAuthorization {
  return { kind: 'rejected', reason, detail };
}

/**
 * Resolves the dialled number, then authorises the callback against that number's
 * credentials.
 *
 * Returns `unknown_number` rather than an error when the number is not provisioned
 * here, so the API layer can answer with a single opaque rejection.
 */
export async function resolveAndAuthorizeCallback(input: {
  readonly directory: ProvisionedVoiceNumberDirectory;
  readonly verifier: CallbackSignatureVerifier;
  readonly request: VoiceCallbackRequest;
  readonly event: VoiceProviderEvent;
  readonly maxClockSkewSeconds?: number;
}): Promise<{
  readonly authorization: VoiceCallbackAuthorization;
  readonly number: ProvisionedVoiceNumber | null;
}> {
  const number = await input.directory.findByNumber(input.event.call.toNumber);
  if (number === null) {
    return {
      authorization: rejection(
        'unknown_number',
        `no provisioned number matches ${input.event.call.toNumber}`,
      ),
      number: null,
    };
  }
  const authorization = await authorizeVoiceCallback({
    request: input.request,
    event: input.event,
    number,
    verifier: input.verifier,
    maxClockSkewSeconds: input.maxClockSkewSeconds,
  });
  return { authorization, number };
}

export async function authorizeVoiceCallback(
  options: AuthorizeVoiceCallbackOptions,
): Promise<VoiceCallbackAuthorization> {
  const { request, event, number } = options;
  const maxSkew = options.maxClockSkewSeconds ?? DEFAULT_MAX_CLOCK_SKEW_SECONDS;

  if (number.country !== 'AU' || number.number !== event.call.toNumber) {
    return rejection('unknown_number', 'the resolved number does not match the dialled number');
  }
  if (event.companyId !== undefined && event.companyId !== number.companyId) {
    return rejection('company_mismatch', 'the callback names a company that does not own the dialled number');
  }
  if (!isActiveAt(number, request.receivedAt)) {
    return rejection('number_inactive', 'the dialled number is not active for this delivery time');
  }

  const headers = parseSignatureHeaders(request.headers);
  switch (headers.kind) {
    case 'missing':
      return rejection('missing_signature_headers', headers.detail);
    case 'malformed_signature':
      return rejection('malformed_signature', headers.detail);
    case 'malformed_timestamp':
      return rejection('malformed_timestamp', headers.detail);
    case 'ok':
      break;
  }

  const receivedSeconds = Math.floor(Date.parse(request.receivedAt) / 1000);
  const skewSeconds = Math.abs(receivedSeconds - headers.timestamp);
  if (!Number.isFinite(skewSeconds) || skewSeconds > maxSkew) {
    return rejection(
      'stale_timestamp',
      `the callback timestamp is ${skewSeconds}s from the delivery time, beyond the ${maxSkew}s window`,
    );
  }

  const credential = number.credentials.find((candidate) => candidate.keyId === headers.keyId) ?? null;
  if (credential === null) {
    return rejection('unknown_credential', `no credential ${headers.keyId} is provisioned for this number`);
  }
  if (!isCredentialActiveAt(credential, request.receivedAt)) {
    return rejection('credential_inactive', `credential ${credential.credentialId} is outside its validity window`);
  }

  const verified = await options.verifier.verify({
    keyId: credential.keyId,
    secret: credential.secret,
    timestamp: headers.timestamp,
    rawBody: request.rawBody,
    signature: headers.signature,
  });
  if (!verified) {
    return rejection('signature_mismatch', 'the callback signature does not match the provisioned credential');
  }

  return {
    kind: 'authorized',
    companyId: number.companyId,
    numberId: number.numberId,
    toNumber: number.number,
    keyId: headers.keyId,
    credentialId: credential.credentialId,
    authenticatedAt: request.receivedAt,
    receivedAt: request.receivedAt,
  };
}

function isActiveAt(number: ProvisionedVoiceNumber, at: string): boolean {
  const instant = Date.parse(at);
  const activeFrom = Date.parse(number.activeFrom);
  if (!Number.isFinite(instant) || !Number.isFinite(activeFrom)) return false;
  if (instant < activeFrom) return false;
  if (number.activeUntil === undefined) return true;
  const activeUntil = Date.parse(number.activeUntil);
  return Number.isFinite(activeUntil) && instant <= activeUntil;
}

function isCredentialActiveAt(credential: VoiceNumberCredential, at: string): boolean {
  const instant = Date.parse(at);
  const notBefore = Date.parse(credential.notBefore);
  if (!Number.isFinite(instant) || !Number.isFinite(notBefore)) return false;
  if (credential.revokedAt !== undefined && instant >= Date.parse(credential.revokedAt)) return false;
  if (instant < notBefore) return false;
  if (credential.expiresAt === undefined) return true;
  const expiresAt = Date.parse(credential.expiresAt);
  return Number.isFinite(expiresAt) && instant < expiresAt;
}
