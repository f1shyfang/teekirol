/**
 * SMS content measurement.
 *
 * Segment counts are a property of the network, not of any one provider, so they are
 * measured here once. A reply that would cost more segments than the channel allows is
 * refused rather than truncated: a confirmation that loses its reference is worse than no
 * confirmation, and the conversation layer can rewrite the text deliberately.
 */

/** Characters of the GSM 03.38 default alphabet: one septet each. */
const GSM7_BASIC =
  '@\u00a3$\u00a5\u00e8\u00e9\u00f9\u00ec\u00f2\u00c7\n\u00d8\u00f8\r\u00c5\u00e5\u0394_\u03a6\u0393\u039b\u03a9\u03a0\u03a8\u03a3\u0398\u039e\u00c6\u00e6\u00df\u00c9 !"#\u00a4%&\'()*+,-./0123456789:;<=>?\u00a1ABCDEFGHIJKLMNOPQRSTUVWXYZ\u00c4\u00d6\u00d1\u00dc\u00a7\u00bfabcdefghijklmnopqrstuvwxyz\u00e4\u00f6\u00f1\u00fc\u00e0';

/** Characters that escape into two septets. */
const GSM7_EXTENDED = '^{}\\[~]|\u20ac';

const GSM7_BASIC_SET = new Set(GSM7_BASIC.split(''));
const GSM7_EXTENDED_SET = new Set(GSM7_EXTENDED.split(''));

export type SmsEncoding = 'gsm7' | 'ucs2';

export interface SmsBodyMeasurement {
  readonly encoding: SmsEncoding;
  /** Septets for GSM-7, UTF-16 code units for UCS-2. */
  readonly units: number;
  readonly segments: number;
  readonly limit: number;
  readonly fits: boolean;
}

/** Maximum segments one automated reply may use. Six segments is 918 GSM-7 characters. */
export const SMS_MAX_SEGMENTS = 6;

const SINGLE_SEGMENT_UNITS: Record<SmsEncoding, number> = { gsm7: 160, ucs2: 70 };
const MULTIPART_UNITS: Record<SmsEncoding, number> = { gsm7: 153, ucs2: 67 };

export function measureSmsBody(text: string, limit = SMS_MAX_SEGMENTS): SmsBodyMeasurement {
  let units = 0;
  let encoding: SmsEncoding = 'gsm7';
  for (const character of text) {
    if (GSM7_BASIC_SET.has(character)) {
      units += 1;
      continue;
    }
    if (GSM7_EXTENDED_SET.has(character)) {
      units += 2;
      continue;
    }
    encoding = 'ucs2';
    break;
  }
  if (encoding === 'ucs2') {
    // UCS-2 counts UTF-16 code units, so an astral character (a surrogate pair) is two.
    units = text.length;
  }
  const single = units <= SINGLE_SEGMENT_UNITS[encoding];
  const segments = units === 0 ? 0 : single ? 1 : Math.ceil(units / MULTIPART_UNITS[encoding]);
  return { encoding, units, segments, limit, fits: segments <= limit };
}
