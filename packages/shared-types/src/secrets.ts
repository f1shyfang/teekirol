/**
 * Fields that must never appear in a message, case record or trace.
 *
 * Verification secrets (one-time codes, response values, PINs, passwords) and full
 * card numbers stay out of conversation history and execution traces. Both runtimes
 * enforce the same rule: the TypeScript check below and `tools/contracts.py`.
 */
export const FORBIDDEN_RECORD_KEY_PATTERN =
  /^(otp|otp_?code|one_?time_?code|pin|passcode|password|secret|verification_?secret|security_?answer|card_?number|full_?card_?number|pan|cvv|cvc|track_?data)$/i;

/** JSON paths of every forbidden field found in `value`. */
export function findVerificationSecrets(value: unknown, path = '$'): string[] {
  const found: string[] = [];
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      found.push(...findVerificationSecrets(item, `${path}[${index}]`));
    });
    return found;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const childPath = `${path}.${key}`;
      if (FORBIDDEN_RECORD_KEY_PATTERN.test(key)) found.push(childPath);
      found.push(...findVerificationSecrets(child, childPath));
    }
  }
  return found;
}

/** Throw when a record would carry a verification secret or a full card number. */
export function assertNoVerificationSecrets(value: unknown, label = 'record'): void {
  const found = findVerificationSecrets(value);
  if (found.length > 0) {
    throw new TypeError(`${label}: verification secrets must not be recorded (${found.join(', ')})`);
  }
}
