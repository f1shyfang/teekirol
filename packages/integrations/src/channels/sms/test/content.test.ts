import assert from 'node:assert/strict';
import test from 'node:test';

import { SMS_MAX_SEGMENTS, measureSmsBody } from '../content.js';

test('plain text fits a single GSM-7 segment up to 160 characters', () => {
  assert.equal(measureSmsBody('a'.repeat(160)).segments, 1);
  assert.equal(measureSmsBody('a'.repeat(160)).encoding, 'gsm7');
  assert.equal(measureSmsBody('a'.repeat(161)).segments, 2);
});

test('multipart GSM-7 segments hold 153 characters each', () => {
  assert.equal(measureSmsBody('a'.repeat(153 * 2)).segments, 2);
  assert.equal(measureSmsBody('a'.repeat(153 * 2 + 1)).segments, 3);
});

test('characters outside the GSM-7 alphabet switch the whole message to UCS-2', () => {
  const emoji = measureSmsBody('Your booking moved to Friday \u{1f4c5}');
  assert.equal(emoji.encoding, 'ucs2', 'one emoji makes the whole message UCS-2');

  assert.equal(measureSmsBody('\u304a'.repeat(70)).segments, 1);
  assert.equal(measureSmsBody('\u304a'.repeat(71)).segments, 2);
  assert.equal(measureSmsBody('\u304a'.repeat(67 * 2)).segments, 2);
  assert.equal(measureSmsBody('\u304a'.repeat(67 * 2 + 1)).segments, 3);

  // UCS-2 counts UTF-16 code units, so an astral character costs two.
  assert.equal(measureSmsBody('\u{1f4c5}').units, 2);
  assert.equal(measureSmsBody('\u{1f4c5}'.repeat(36)).segments, 2);

  // These are inside the GSM-7 alphabet, so they stay cheap: 160 per segment.
  assert.equal(measureSmsBody('\u00e9'.repeat(70)).encoding, 'gsm7');
  assert.equal(measureSmsBody('\u00e9'.repeat(160)).segments, 1);
});

test('GSM-7 extension characters cost two septets', () => {
  assert.equal(measureSmsBody('a'.repeat(159) + '\u20ac').units, 161);
  assert.equal(measureSmsBody('a'.repeat(159) + '\u20ac').segments, 2);
});

test('an over-long reply is reported rather than silently truncated', () => {
  const measurement = measureSmsBody('a'.repeat(10_000));
  assert.equal(measurement.fits, false);
  assert.equal(measurement.limit, SMS_MAX_SEGMENTS);
  assert.ok(measurement.segments > SMS_MAX_SEGMENTS);
});

test('an empty body uses no segments', () => {
  assert.equal(measureSmsBody('').segments, 0);
  assert.equal(measureSmsBody('').fits, true);
});
