/**
 * Compatibility normalization with a mapping back to original UTF-16 spans.
 *
 * Detectors run on a folded copy of the text: each source code point is replaced by its
 * NFKC compatibility form and then lowercased. Compatibility forms (fullwidth letters,
 * fullwidth `@` and `.`, mathematical digits) therefore cannot evade a detector, and a
 * detector result can always be translated back to the exact original offsets.
 *
 * Two properties matter for correctness:
 *
 * - Case conversion is applied per code point, never to the whole string, so a mapping
 *   cannot expand in one place and shift every later replacement.
 * - The mask replaces the original slice, not the folded text, so a replacement never
 *   carries a normalized character into the admitted content.
 *
 * The caller must bound the input before folding. Every guard entry point compares the
 * immutable size ceiling first, so a folded copy is at most a small multiple of 8,000
 * code units. This module deliberately does not truncate: a silent cut would let a span
 * survive at a position the caller believes was checked.
 */

export interface FoldedText {
  /** NFKC-normalized, lowercased text used for matching only. */
  readonly text: string;
  /** Original UTF-16 start offset for each folded code unit. */
  readonly originStart: readonly number[];
  /** Original UTF-16 end offset (exclusive) for each folded code unit. */
  readonly originEnd: readonly number[];
}

/** Fold `input` and record, for every produced code unit, the source code point it came from. */
export function foldText(input: string): FoldedText {
  const units: string[] = [];
  const originStart: number[] = [];
  const originEnd: number[] = [];
  let index = 0;
  while (index < input.length) {
    const codePoint = input.codePointAt(index);
    if (codePoint === undefined) break;
    const width = codePoint > 0xffff ? 2 : 1;
    const character = String.fromCodePoint(codePoint);
    let folded: string;
    try {
      folded = character.normalize('NFKC');
    } catch {
      folded = character;
    }
    folded = folded.toLowerCase();
    if (folded.length === 0) folded = character.toLowerCase();
    for (let unit = 0; unit < folded.length; unit += 1) {
      units.push(folded[unit] as string);
      originStart.push(index);
      originEnd.push(index + width);
    }
    index += width;
  }
  return { text: units.join(''), originStart, originEnd };
}

/** Fold a value that has no span meaning, such as a protected term or a configured proof. */
export function foldValue(value: string): string {
  return foldText(value).text;
}

/**
 * Translate a span found in the folded text back to the original text.
 *
 * `null` means the span cannot be expressed in the original text. A caller must treat that
 * as a refusal rather than skipping the match, so an unmappable match can never be admitted.
 */
export function toOriginalSpan(
  folded: FoldedText,
  start: number,
  end: number,
): { start: number; end: number } | null {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) return null;
  if (end > folded.originStart.length) return null;
  const originalStart = folded.originStart[start];
  const originalEnd = folded.originEnd[end - 1];
  if (originalStart === undefined || originalEnd === undefined) return null;
  if (originalEnd <= originalStart) return null;
  return { start: originalStart, end: originalEnd };
}
