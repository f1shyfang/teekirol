/**
 * The two local fixture ledgers, read as independent oracles.
 *
 * - the merchant ledger is the synthetic provider's own record. It is a directory of
 *   private, one-receipt-per-key files named `receipt-v1-<sha256(company + key)>.json`,
 *   written by the transport before `send` answers and never rewritten. Reading it answers
 *   "how many logical sends left, with exactly which approved words, on which thread";
 * - the booking ledger is the baseline pilot's backend. An outreach inquiry must never
 *   appear in it at all, which is a property of the file, not of a flag.
 *
 * Both are read from disk after the API has written them, so a claim in the database cannot
 * make an effect true that the ledger does not show.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ledgerDirFor } from './env.mjs';

export const RECEIPT_PATTERN = /^receipt-v1-[a-f0-9]{64}\.json$/;
const PRIVATE_TEMPORARY = /^\..*\.tmp$/;

export function merchantLedgerDirectory(fixtureDir) {
  return ledgerDirFor(fixtureDir);
}

export function bookingLedgerFile(fixtureDir) {
  return join(fixtureDir, 'booking-fixture.json');
}

/** Every file name in the ledger directory, including refused and temporary entries. */
export function ledgerEntries(directory) {
  try {
    return readdirSync(directory).sort();
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

function assertReceipt(file, value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`merchant ledger: ${file} is not a JSON object`);
  }
  if (value.version !== 1) {
    throw new Error(`merchant ledger: ${file} has version ${JSON.stringify(value.version)}, not 1`);
  }
  for (const key of [
    'transportId',
    'companyId',
    'caseId',
    'sendKey',
    'channel',
    'destinationRef',
    'subject',
    'question',
    'messageDigest',
    'replyHandleDigest',
    'threadRef',
    'providerReceiptRef',
    'recordedAt',
    'expiresAt',
  ]) {
    if (typeof value[key] !== 'string' || value[key] === '') {
      throw new Error(`merchant ledger: ${file} has no "${key}"`);
    }
  }
  if (value.state !== 'accepted' && value.state !== 'rejected') {
    throw new Error(`merchant ledger: ${file} has state ${JSON.stringify(value.state)}`);
  }
  if (value.effectCount !== 0 && value.effectCount !== 1) {
    throw new Error(`merchant ledger: ${file} has effect count ${JSON.stringify(value.effectCount)}`);
  }
}

/**
 * All receipts, accepted and refused. A file that exists but is malformed raises: treating
 * it as absent could let a second send through.
 *
 * Only completed `receipt-v1-*.json` names are read. A private temporary belongs to an
 * install in progress and carries no outcome.
 */
export function readMerchantReceipts(directory) {
  const receipts = [];
  for (const name of ledgerEntries(directory)) {
    if (PRIVATE_TEMPORARY.test(name)) continue;
    if (!RECEIPT_PATTERN.test(name)) continue;
    const file = join(directory, name);
    const value = JSON.parse(readFileSync(file, 'utf8'));
    assertReceipt(name, value);
    receipts.push({ ...value, file: name });
  }
  return receipts.sort((left, right) =>
    left.recordedAt === right.recordedAt
      ? left.sendKey.localeCompare(right.sendKey)
      : left.recordedAt.localeCompare(right.recordedAt),
  );
}

/** The receipts that applied an effect. A refusal is recorded with `effectCount: 0`. */
export function observedSends(receipts) {
  return receipts.filter((receipt) => receipt.effectCount === 1);
}

/** The raw bytes of every receipt file, for a leak scan that must not trust a parsed view. */
export function receiptText(directory) {
  let text = '';
  for (const name of ledgerEntries(directory)) {
    if (!RECEIPT_PATTERN.test(name)) continue;
    text += `\n${readFileSync(join(directory, name), 'utf8')}`;
  }
  return text;
}

export function readBookingLedger(fixtureDir) {
  const file = bookingLedgerFile(fixtureDir);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function charges(ledger) {
  if (ledger === null) return [];
  const all = [];
  for (const booking of ledger.bookings ?? []) {
    for (const charge of booking.charges ?? []) all.push(charge);
  }
  return all;
}

export function operations(ledger) {
  if (ledger === null) return [];
  return (ledger.operations ?? []).map((entry) => entry.record ?? entry);
}
