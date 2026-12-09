/**
 * The merchant callback, signed the way the fixture provider would sign it.
 *
 * This is deliberately a second implementation of the documented contract in
 * `apps/api/src/coordination/callback.ts` rather than an import of it: an acceptance test
 * that calls the implementation's own signing helper proves only that the helper is
 * self-consistent. The two strings below are the contract:
 *
 *   transport signature  = sha256=<hex>  HMAC(relaySecret,  `${timestamp}.` || rawBytes)
 *   merchant proof       = sha256=<hex>  HMAC(merchantSecret, `${timestamp}.${accountRef}.${payloadDigest}`)
 *
 * with `payloadDigest = sha256:<hex> sha256(rawBytes)`. Both proofs cover the exact bytes
 * that are posted, which is why every variant below is built from a byte buffer and is sent
 * verbatim. A request is never re-serialised after it is signed.
 *
 * The thread reference is required, never generated: a reply on a random thread is a
 * negative case, and a successful reply must arrive on the thread the send wrote.
 */
import { createHash, createHmac, randomUUID } from 'node:crypto';

import { API_URL, MERCHANT, MERCHANT_SECRET, RELAY_SECRET } from './env.mjs';

export const CALLBACK_PATH = '/coordination/merchant-callback';
export const CALLBACK_URL = `${API_URL}${CALLBACK_PATH}`;

export function hmacHex(secret, input) {
  return createHmac('sha256', secret).update(input, 'utf8').digest('hex');
}

export function hmacBytes(secret, prefix, bytes) {
  return createHmac('sha256', secret).update(prefix, 'utf8').update(bytes).digest('hex');
}

export function sha256HexBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function timestampSeconds(at = Date.now()) {
  return String(Math.floor(at / 1000));
}

/** A callback body that names only opaque references, as the contract requires. */
export function callbackPayload({
  replyHandle,
  threadRef,
  eventId,
  receivedAt,
  body = 'Yes',
  fromDisplayName = MERCHANT.displayName,
  overrides = {},
}) {
  if (typeof replyHandle !== 'string' || replyHandle === '') {
    throw new TypeError('a callback needs the reply handle of a live send');
  }
  if (typeof threadRef !== 'string' || threadRef === '') {
    throw new TypeError('a callback needs an explicit thread reference');
  }
  return {
    eventId: eventId ?? `evt.${randomUUID()}`,
    accountRef: MERCHANT.accountRef,
    merchantPrincipalRef: MERCHANT.principalRef,
    replyHandle,
    threadRef,
    receivedAt: receivedAt ?? new Date().toISOString(),
    fromDisplayName,
    body,
    ...overrides,
  };
}

function bodyBytesOf({ payload, rawBody, bodyBytes }) {
  if (bodyBytes !== undefined) return Buffer.from(bodyBytes);
  if (rawBody !== undefined) return Buffer.from(rawBody, 'utf8');
  if (payload === undefined) throw new TypeError('a signed callback needs a payload or raw bytes');
  return Buffer.from(JSON.stringify(payload), 'utf8');
}

/**
 * A signed callback request.
 *
 * `bodyBytes` is signed and sent exactly as given, which is what the non-UTF-8 and BOM
 * cases need: a string round-trip would replace the invalid bytes or normalise the prefix,
 * and the boundary under test would never be reached.
 */
export function signedCallback({
  payload,
  rawBody,
  bodyBytes,
  at = Date.now(),
  relaySecret = RELAY_SECRET,
  merchantSecret = MERCHANT_SECRET,
  includeSignature = true,
  includeProof = true,
  accountForProof = MERCHANT.accountRef,
}) {
  const bytes = bodyBytesOf({ payload, rawBody, bodyBytes });
  const body = bytes.toString('utf8');
  const timestamp = timestampSeconds(at);
  const digest = `sha256:${sha256HexBytes(bytes)}`;
  const headers = {
    'content-type': 'application/json',
    'x-teekirol-timestamp': timestamp,
  };
  if (includeSignature) {
    headers['x-teekirol-signature'] = `sha256=${hmacBytes(relaySecret, `${timestamp}.`, bytes)}`;
  }
  if (includeProof) {
    headers['x-teekirol-merchant-proof'] = `sha256=${hmacHex(
      merchantSecret,
      `${timestamp}.${accountForProof}.${digest}`,
    )}`;
  }
  return { headers, bytes, body, digest };
}

/** Posts the bytes exactly as signed. Never re-serialises a payload after signing it. */
export async function postCallback({ headers, bytes }) {
  const response = await fetch(CALLBACK_URL, {
    method: 'POST',
    headers,
    body: new Uint8Array(bytes),
    redirect: 'manual',
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text === '' ? null : JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  return { status: response.status, body: parsed };
}

/** Bytes that are not valid UTF-8: an opening brace and two stray continuation bytes. */
export function nonUtf8Bytes() {
  return new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]);
}

/** A valid JSON document prefixed with a byte-order mark, which strict decoding keeps. */
export function bomJsonBytes(payload) {
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(payload), 'utf8')]);
}
