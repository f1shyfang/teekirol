/**
 * The reply address, derived from the protocol rather than read from a record.
 *
 * Neither the merchant ledger nor PostgreSQL stores the raw reply handle: the ledger keeps
 * `replyHandleDigest`, the send intent keeps the same digest, and the handle itself exists
 * only in the provider's reply address. A rehearsal that wanted to answer the merchant would
 * otherwise have to invent a handle, and an invented handle proves nothing.
 *
 * So this module re-implements the two derivations the provider and the workflow engine
 * publish, over the real fixture configuration:
 *
 *   reply handle = "r" + sha256(`${replyHandleKey}:${sendKey}`).slice(0, 40)
 *   thread ref   = "thread." + transportId + "." + sha256(`${companyId}:${sendKey}`).slice(0, 24)
 *   handle digest = sha256:<sha256(canonicalJson({ replyHandle }))>
 *
 * `sendKey` is read from the receipt the transport wrote (`outreach.send-<runId>`); the
 * digest is then checked against the receipt AND the send intent before any reply is posted.
 * A drift in the algorithm fails the check instead of silently answering nothing.
 */
import { createHash } from 'node:crypto';

export function sha256Hex(input) {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * The canonical parameter encoding: sorted keys, no whitespace, JSON scalars. Compared
 * against `canonicalJson` in @teekirol/shared-types by the digest check.
 */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (value === null) return 'null';
  throw new TypeError(`cannot canonicalise ${typeof value}`);
}

export function deriveReplyHandle(replyHandleKey, sendKey) {
  return `r${sha256Hex(`${replyHandleKey}:${sendKey}`).slice(0, 40)}`;
}

export function outreachThreadRef(transportId, companyId, sendKey) {
  return `thread.${transportId}.${sha256Hex(`${companyId}:${sendKey}`).slice(0, 24)}`;
}

export function replyHandleDigest(handle) {
  return `sha256:${sha256Hex(canonicalJson({ replyHandle: handle }))}`;
}

/**
 * The reply address of one recorded send.
 *
 * The transport id comes from the receipt rather than from a constant, so a renamed
 * transport is caught by the caller's comparison with the configured constant instead of
 * being silently reproduced.
 */
export function replyAddressOf(receipt, { companyId, replyHandleKey }) {
  const handle = deriveReplyHandle(replyHandleKey, receipt.sendKey);
  return {
    sendKey: receipt.sendKey,
    handle,
    threadRef: outreachThreadRef(receipt.transportId, companyId, receipt.sendKey),
    digest: replyHandleDigest(handle),
  };
}
