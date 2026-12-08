import { createHmac } from 'node:crypto';

import type { SmsHmac } from '@teekirol/integrations/dist/channels/sms/index.js';

/**
 * The real callback MAC, wired from `node:crypto`.
 *
 * The channel package deliberately has no Node built-ins, so the primitive is supplied by
 * the runtime that has them. `test/node-crypto-hmac.test.ts` pins this implementation to the
 * RFC 4231 HMAC-SHA256 vectors, which is what lets the package's authentication rules be
 * tested with a stand-in.
 */
export const nodeCryptoHmac: SmsHmac = {
  async computeHex({ secret, message }) {
    return createHmac('sha256', secret).update(message, 'utf8').digest('hex');
  },
};
