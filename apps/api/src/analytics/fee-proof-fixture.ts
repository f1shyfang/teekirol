/**
 * The synthetic fee proof a fixture rehearsal may pin, and nothing more.
 *
 * The slice persists offers, their reply basis and the customer turns, but it stores no
 * customer-visible fee quote and records no delivery of its own beyond what the transport
 * wrote on the message. A fee-omission finding needs a quote, the exact offer version the
 * customer could read, and an authenticated receipt that precedes the question — all bound
 * to one case, thread, booking and revision. A rehearsal states those facts here so the
 * operator port can check them against the records instead of inventing them.
 *
 * What this module is:
 *
 * - **A strict, versioned input.** `fee_proof/v1` names the company and, for each case, the
 *   thread and booking, the quotes that were in force (identifier, revision, money and
 *   effective window) and the offers that cited them (message identifier, terms revision,
 *   the parameters digest the reply was composed from, and the transport's receipt id and
 *   instant). An unknown field, a missing version, a duplicate identity or a value wider
 *   than the column it will be compared with is refused, never repaired.
 * - **Read-only and scoped.** The reader answers one question — the proof pinned for this
 *   company and this case — and exposes no write, send, charge or billing capability.
 * - **Never trusted by itself.** Nothing here is a finding. The port matches every fact to
 *   the stored message, its reply basis, its operation and its proposal, and to the visible
 *   offer text; a proof that disagrees with any stored fact, a message that is merely `sent`
 *   or `failed`, and a case with no proof all stay unassessable.
 *
 * What it is not: an operator input. Nothing reaches this reader from an HTTP body or an
 * actor session. The composition builds it from configuration, only for fixture analytics,
 * and a deployment that never pinned a fee has no such file and reads nothing.
 */
import { readFileSync, statSync } from 'node:fs';

import { digestSchema, moneySchema, timestampSchema, uuidSchema } from '@teekirol/shared-types';
import type { Money } from '@teekirol/shared-types';
import { z } from 'zod';

/** The only version this reader accepts. A future file is refused, not guessed at. */
export const FEE_PROOF_VERSION = 'fee_proof/v1' as const;

/** The widths the compared columns have: none of these values is created here. */
const QUOTE_ID_MAX = 128;
const TERMS_REVISION_MAX = 64;
const RECEIPT_ID_MAX = 200;

const MAX_CASES = 20;
const MAX_QUOTES_PER_CASE = 5;
const MAX_OFFERS_PER_CASE = 20;
/** The whole file is bounded, so a rehearsal cannot turn a read into a scan. */
const MAX_FILE_BYTES = 64 * 1024;
/** `feeMinor` is a 32-bit column, so a larger amount could never be persisted. */
const MAX_AMOUNT_MINOR = 2_147_483_647;

function boundedText(max: number) {
  return z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value.trim() === value && value.length > 0, 'a pinned value has no padding');
}

/** The money a quote was written for, bounded to the integer the proposal column holds. */
const feeMoneySchema = moneySchema.refine(
  (value) => value.amountMinor <= MAX_AMOUNT_MINOR,
  `a quoted amount may not exceed ${MAX_AMOUNT_MINOR} minor units`,
);

/**
 * One quote that was in force for the case.
 *
 * The revision is what an offer cites; the effective window is read against the offer's own
 * composition instant, so a quote that was not yet in force cannot bind an earlier offer.
 */
export const feeProofQuoteSchema = z
  .object({
    quoteId: boundedText(QUOTE_ID_MAX),
    revision: boundedText(TERMS_REVISION_MAX),
    money: feeMoneySchema,
    effectiveFrom: timestampSchema,
    effectiveTo: timestampSchema.optional(),
    supersededAt: timestampSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.effectiveTo !== undefined && Date.parse(value.effectiveTo) <= Date.parse(value.effectiveFrom)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a quote window ends after it starts' });
    }
    if (value.supersededAt !== undefined && Date.parse(value.supersededAt) < Date.parse(value.effectiveFrom)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a quote is not superseded before it is in force' });
    }
  });

/**
 * One stored outbound offer, as the rehearsal pinned it.
 *
 * `parametersDigest` is the digest the reply was composed from and the proposal recorded, so
 * the amount and currency are read from the persisted proposal and compared, never copied
 * from this file. `receiptId` must be the transport's own receipt for the message and must
 * differ from the message id: one identifier cannot be both the offer and its delivery.
 */
export const feeProofOfferSchema = z
  .object({
    offerMessageId: uuidSchema,
    quoteId: boundedText(QUOTE_ID_MAX),
    termsRevision: boundedText(TERMS_REVISION_MAX),
    parametersDigest: digestSchema,
    receiptId: boundedText(RECEIPT_ID_MAX),
    deliveredAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.receiptId === value.offerMessageId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'a delivery receipt is not the offer message it delivered',
      });
    }
  });

/** One case's proof: the thread and booking it is scoped to, with its quotes and offers. */
export const feeProofCaseSchema = z
  .object({
    caseId: uuidSchema,
    /** The case's own message thread. `CaseMessage` carries no other thread identity. */
    threadId: uuidSchema,
    bookingId: uuidSchema,
    quotes: z.array(feeProofQuoteSchema).min(1).max(MAX_QUOTES_PER_CASE),
    offers: z.array(feeProofOfferSchema).min(1).max(MAX_OFFERS_PER_CASE),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.threadId !== value.caseId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'the pinned thread is the case thread the stored messages belong to',
      });
    }
    const quoteIds = new Set<string>();
    for (const quote of value.quotes) {
      if (quoteIds.has(quote.quoteId)) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: `quote ${quote.quoteId} is pinned twice` });
      }
      quoteIds.add(quote.quoteId);
    }
    const offerIds = new Set<string>();
    const receiptIds = new Set<string>();
    for (const offer of value.offers) {
      if (offerIds.has(offer.offerMessageId)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `offer ${offer.offerMessageId} is pinned twice`,
        });
      }
      offerIds.add(offer.offerMessageId);
      if (receiptIds.has(offer.receiptId)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `receipt ${offer.receiptId} is claimed by two offers`,
        });
      }
      receiptIds.add(offer.receiptId);
      const quote = value.quotes.find((entry) => entry.quoteId === offer.quoteId);
      if (quote === undefined) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `offer ${offer.offerMessageId} cites quote ${offer.quoteId}, which this case does not pin`,
        });
        continue;
      }
      if (offer.termsRevision !== quote.revision) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `offer ${offer.offerMessageId} was not composed from the revision quote ${quote.quoteId} pins`,
        });
      }
    }
  });

/** The whole pinned input. */
export const feeProofFixtureSchema = z
  .object({
    version: z.literal(FEE_PROOF_VERSION),
    companyId: uuidSchema,
    cases: z.array(feeProofCaseSchema).max(MAX_CASES),
  })
  .strict()
  .superRefine((value, context) => {
    const caseIds = new Set<string>();
    for (const entry of value.cases) {
      if (caseIds.has(entry.caseId)) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: `case ${entry.caseId} is pinned twice` });
      }
      caseIds.add(entry.caseId);
    }
  });

export type FeeProofQuote = z.infer<typeof feeProofQuoteSchema>;
export type FeeProofOffer = z.infer<typeof feeProofOfferSchema>;
export type FeeProofCase = z.infer<typeof feeProofCaseSchema>;
export type FeeProofFixture = z.infer<typeof feeProofFixtureSchema>;

/**
 * The only capability the overview holds over the pinned proof: read one case's facts.
 *
 * The caller names its own company and case, and a proof pinned for another company or
 * another case is never returned. There is no write, no dispatch, no charge and no way to
 * widen the scope of an answer.
 */
export interface FeeProofPort {
  read(input: { readonly companyId: string; readonly caseId: string }): FeeProofCase | null;
}

export interface FeeProofFixtureReaderOptions {
  /** The file the deployment configured. Absent from disk, the reader answers nothing. */
  readonly filePath: string;
  /** A line for the boot log when the file is present but unusable. Never its contents. */
  readonly log?: (line: string) => void;
  readonly maxBytes?: number;
}

/**
 * Read the pinned proof from one file, or nothing.
 *
 * The file is parsed once per (mtime, size) and cached; a file that does not exist is not an
 * error, because a deployment that pins no fee proof is the normal case. A file that exists
 * but is unreadable, oversized or not `fee_proof/v1` is reported once and then yields
 * nothing: a malformed rehearsal cannot become evidence.
 */
export function createFeeProofFixtureReader(options: FeeProofFixtureReaderOptions): FeeProofPort {
  const maxBytes = options.maxBytes ?? MAX_FILE_BYTES;
  let cached: { readonly key: string; readonly document: FeeProofFixture } | null = null;
  let reported = false;

  const report = (line: string): void => {
    if (reported) return;
    reported = true;
    options.log?.(line);
  };

  function load(): FeeProofFixture | null {
    let key: string;
    try {
      const stat = statSync(options.filePath);
      if (!stat.isFile()) return null;
      key = `${stat.mtimeMs}:${stat.size}`;
      if (stat.size > maxBytes) {
        report(`the fee proof file is larger than ${maxBytes} bytes, so it is not read`);
        return null;
      }
    } catch {
      // No pin: the ordinary deployment. Nothing to report and nothing to read.
      return null;
    }
    if (cached !== null && cached.key === key) return cached.document;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(options.filePath, 'utf8')) as unknown;
    } catch {
      report('the fee proof file is not readable JSON, so it is not read');
      return null;
    }
    const parsed = feeProofFixtureSchema.safeParse(raw);
    if (!parsed.success) {
      report(
        `the fee proof file is not ${FEE_PROOF_VERSION} (${parsed.error.issues[0]?.message ?? 'no reason given'}), so it is not read`,
      );
      return null;
    }
    cached = { key, document: parsed.data };
    return parsed.data;
  }

  return {
    read(input) {
      if (typeof input.companyId !== 'string' || typeof input.caseId !== 'string') return null;
      const document = load();
      if (document === null || document.companyId !== input.companyId) return null;
      return document.cases.find((entry) => entry.caseId === input.caseId) ?? null;
    },
  };
}

/** What the stored offer text says about the quoted fee. */
export type VisibleFee = 'shown' | 'omitted' | 'unclear';

/**
 * Whether one stored offer shows the fee it was composed from.
 *
 * The test is narrow on purpose: the ISO currency code and the exact two-decimal amount, in
 * either order, is a shown fee. An amount without its code is `unclear` rather than
 * `omitted`, because an offer that may have shown a number the reader cannot bind must not
 * be read as silence. Nothing else in the text is interpreted.
 */
export function visibleFeeInOfferText(text: string, money: Money): VisibleFee {
  const normalised = text.normalize('NFKC').replace(/\s+/gu, ' ').toLowerCase();
  const amount = (money.amountMinor / 100).toFixed(2);
  const currency = money.currency.toLowerCase();
  if (normalised.includes(`${currency} ${amount}`) || normalised.includes(`${amount} ${currency}`)) {
    return 'shown';
  }
  return normalised.includes(amount) ? 'unclear' : 'omitted';
}
