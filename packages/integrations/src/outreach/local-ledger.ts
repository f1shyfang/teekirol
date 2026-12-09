import {
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';

import { sha256Hex } from '@teekirol/shared-types';

import {
  OUTREACH_LEDGER_VERSION,
  OutreachLedgerKeyReuseError,
  type OutreachLedgerReceipt,
  type OutreachLedgerStore,
} from './ledger.js';

/**
 * A local directory of immutable receipt files: one file per company and send key.
 *
 * Scope rules, matching the booking fixture store:
 *
 * - **Local development and tests only.** No encryption and no retention policy. The
 *   directory comes from the caller, never from a deployment default.
 * - **No external service.** No database, no credentials, no network.
 * - **Fail closed.** A file that exists but is not a version 1 receipt raises instead of
 *   being treated as absent, because starting empty would forget that a send left and let
 *   a second one through.
 * - **Install once.** A receipt is written to a private temporary file in the same
 *   directory, flushed, and then hard-linked to its final name. A hard link fails if the
 *   name exists, so the first writer wins and no later writer — in this process or another
 *   one — can replace the receipt that is already durable.
 * - **Read never writes.** A lookup opens the receipt file and reads it. There is no
 *   counter to bump, so a lookup cannot rewrite, truncate or race a concurrent install.
 */
export interface LocalOutreachLedgerOptions {
  /** Directory holding the receipt files. Created on the first install. */
  readonly directory: string;
}

const RECEIPT_PREFIX = `receipt-v${OUTREACH_LEDGER_VERSION}-`;
const RECEIPT_SUFFIX = '.json';

export class InvalidOutreachLedgerError extends Error {
  constructor(
    readonly filePath: string,
    detail: string,
  ) {
    super(`outreach ledger: the receipt at ${filePath} ${detail}`);
    this.name = 'InvalidOutreachLedgerError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isErrno(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

function assertReceipt(filePath: string, value: unknown): asserts value is OutreachLedgerReceipt {
  if (!isRecord(value)) throw new InvalidOutreachLedgerError(filePath, 'is not a JSON object');
  if (value.version !== OUTREACH_LEDGER_VERSION) {
    throw new InvalidOutreachLedgerError(
      filePath,
      `has version ${JSON.stringify(value.version)}; only version ${OUTREACH_LEDGER_VERSION} is supported`,
    );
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
  ] as const) {
    if (typeof value[key] !== 'string' || value[key] === '') {
      throw new InvalidOutreachLedgerError(filePath, `has no "${key}"`);
    }
  }
  if (value.state !== 'accepted' && value.state !== 'rejected') {
    throw new InvalidOutreachLedgerError(filePath, `has state ${JSON.stringify(value.state)}`);
  }
  if (value.effectCount !== 0 && value.effectCount !== 1) {
    throw new InvalidOutreachLedgerError(
      filePath,
      `has effect count ${JSON.stringify(value.effectCount)}; a key carries at most one effect`,
    );
  }
  if (value.rejectionReason !== undefined && typeof value.rejectionReason !== 'string') {
    throw new InvalidOutreachLedgerError(filePath, 'has a non-text rejection reason');
  }
}

export class LocalOutreachLedger implements OutreachLedgerStore {
  readonly directory: string;
  private temporarySequence = 0;

  constructor(options: LocalOutreachLedgerOptions | string) {
    this.directory = typeof options === 'string' ? options : options.directory;
    if (this.directory.trim() === '') throw new TypeError('outreach ledger: directory must not be empty');
  }

  /** The receipt file for one key. A hash keeps arbitrary identifiers out of the path. */
  filePathFor(companyId: string, sendKey: string): string {
    const name = sha256Hex(`${companyId}\u0000${sendKey}`);
    return join(this.directory, `${RECEIPT_PREFIX}${name}${RECEIPT_SUFFIX}`);
  }

  read(input: { readonly companyId: string; readonly sendKey: string }): OutreachLedgerReceipt | null {
    return this.readFile(this.filePathFor(input.companyId, input.sendKey), input);
  }

  install(receipt: OutreachLedgerReceipt): OutreachLedgerReceipt {
    const target = this.filePathFor(receipt.companyId, receipt.sendKey);
    assertReceipt(target, receipt);
    mkdirSync(this.directory, { recursive: true });

    const temporary = this.writeTemporary(receipt);

    let installed: OutreachLedgerReceipt;
    try {
      linkSync(temporary, target);
      installed = receipt;
    } catch (error) {
      if (!isErrno(error, 'EEXIST')) throw error;
      // Someone else installed first: the receipt on disk is the outcome, and it may only
      // be reported for the same terms.
      const existing = this.readFile(target, receipt);
      if (existing === null) {
        throw new InvalidOutreachLedgerError(target, 'disappeared during install');
      }
      if (existing.messageDigest !== receipt.messageDigest) {
        throw new OutreachLedgerKeyReuseError(
          receipt.sendKey,
          existing.messageDigest,
          receipt.messageDigest,
        );
      }
      installed = existing;
    } finally {
      try {
        unlinkSync(temporary);
      } catch (error) {
        if (!isErrno(error, 'ENOENT')) throw error;
      }
    }

    this.flushDirectory();
    return installed;
  }

  list(): readonly OutreachLedgerReceipt[] {
    let names: string[];
    try {
      names = readdirSync(this.directory);
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return [];
      throw error;
    }
    const receipts: OutreachLedgerReceipt[] = [];
    for (const name of names.sort()) {
      // Only completed receipts are listed; a temporary file belongs to an install in
      // progress and carries no final name yet.
      if (!name.startsWith(RECEIPT_PREFIX) || !name.endsWith(RECEIPT_SUFFIX)) continue;
      const receipt = this.readFile(join(this.directory, name), null);
      if (receipt !== null) receipts.push(receipt);
    }
    return receipts;
  }

  /**
   * Write the receipt to a private temporary file in the ledger directory and flush it.
   *
   * The name is created exclusively and includes the process id, so two installs in one
   * process cannot share it, and the bytes are flushed before the file is linked: a link
   * never publishes unflushed content. A stale temporary left by a killed process is
   * stepped over rather than reused.
   */
  private writeTemporary(receipt: OutreachLedgerReceipt): string {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      this.temporarySequence += 1;
      const temporary = join(
        this.directory,
        `.${RECEIPT_PREFIX}${process.pid}-${this.temporarySequence}.tmp`,
      );
      let descriptor: number;
      try {
        descriptor = openSync(temporary, 'wx', 0o600);
      } catch (error) {
        if (isErrno(error, 'EEXIST')) continue;
        throw error;
      }
      try {
        const bytes = Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
        let written = 0;
        while (written < bytes.length) {
          written += writeSync(descriptor, bytes, written, bytes.length - written);
        }
        fsyncSync(descriptor);
      } catch (error) {
        try {
          unlinkSync(temporary);
        } catch {
          // The temporary is being discarded either way.
        }
        throw error;
      } finally {
        closeSync(descriptor);
      }
      return temporary;
    }
    throw new Error(`outreach ledger: no private temporary file could be created in ${this.directory}`);
  }

  /** Read one receipt. Absent is `null`; present but malformed raises. */
  private readFile(
    path: string,
    expected: { readonly companyId: string; readonly sendKey: string } | null,
  ): OutreachLedgerReceipt | null {
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return null;
      throw error;
    }
    if (text.trim() === '') throw new InvalidOutreachLedgerError(path, 'is empty');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new InvalidOutreachLedgerError(
        path,
        `is not valid JSON (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    assertReceipt(path, parsed);
    if (expected !== null && (parsed.companyId !== expected.companyId || parsed.sendKey !== expected.sendKey)) {
      throw new InvalidOutreachLedgerError(path, 'is filed under a different company and send key');
    }
    return parsed;
  }

  /**
   * Flush the directory entry itself, so the new name survives a crash immediately after
   * `install` returns. Platforms that refuse to fsync a directory handle are tolerated:
   * `EISDIR`, `EPERM`, `EINVAL`, `ENOSYS` and `EBADF` mean the entry will be durable on the
   * next flush rather than that the receipt was lost.
   */
  private flushDirectory(): void {
    let descriptor: number;
    try {
      descriptor = openSync(this.directory, 'r');
    } catch {
      return;
    }
    try {
      fsyncSync(descriptor);
    } catch (error) {
      for (const code of ['EISDIR', 'EPERM', 'EINVAL', 'ENOSYS', 'EBADF']) {
        if (isErrno(error, code)) return;
      }
      throw error;
    } finally {
      closeSync(descriptor);
    }
  }
}

export function createLocalOutreachLedger(options: LocalOutreachLedgerOptions | string): LocalOutreachLedger {
  return new LocalOutreachLedger(options);
}
