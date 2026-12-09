import { sha256Hex } from '@teekirol/shared-types';

import type { SmsHmac } from '../../ports.js';

/**
 * A deterministic stand-in for HMAC-SHA256.
 *
 * It is not HMAC and must never be wired into a deployment. It exists so the channel's
 * authentication *rules* — header presence, version, skew, mismatch, replay ordering — can
 * be tested without a Node built-in in this package. The real primitive is `node:crypto`,
 * wired in `apps/api/src/channels/sms/node-crypto-hmac.ts` and pinned there against the
 * RFC 4231 HMAC-SHA256 vectors.
 */
export const standInMac: SmsHmac = {
  async computeHex({ secret, message }) {
    return sha256Hex(`${secret}\u0000${message}`);
  },
};
