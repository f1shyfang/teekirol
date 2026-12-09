/**
 * Check accounting for the team rehearsal.
 *
 * Three outcomes, and the difference between the last two matters:
 *
 * - `pass` — the assertion ran against a live process and held;
 * - `fail` — it ran and did not hold, or the wiring answered something it must not;
 * - `pending` — a requirement the suite deliberately could not observe. A pending case never
 *   counts as evidence, and the team rehearsal's gate fails the run while any pending check
 *   remains. The current scenarios do not use it: a missing form, row, callback result or
 *   failpoint marker is a `fail`.
 */

const results = [];

export function check(name, ok, detail = '') {
  results.push({ name, status: ok ? 'pass' : 'fail', detail });
  const mark = ok ? 'PASS' : 'FAIL';
  console.log(`${mark}  ${name}${ok || detail === '' ? '' : `\n      ${detail}`}`);
  return ok;
}

export function assertEqual(name, actual, expected) {
  return check(
    name,
    JSON.stringify(actual) === JSON.stringify(expected),
    `expected ${JSON.stringify(expected)}, saw ${JSON.stringify(actual)}`,
  );
}

export function assertOneOf(name, actual, expected) {
  return check(
    name,
    expected.includes(actual),
    `expected one of ${JSON.stringify(expected)}, saw ${JSON.stringify(actual)}`,
  );
}

export function assertIncludes(name, haystack, needle) {
  return check(
    name,
    typeof haystack === 'string' && haystack.includes(needle),
    `expected to find ${JSON.stringify(needle)}`,
  );
}

export function assertNotIncludes(name, haystack, needle) {
  return check(
    name,
    typeof haystack === 'string' && !haystack.includes(needle),
    `expected not to find ${JSON.stringify(needle)}`,
  );
}

export function assertMatches(name, text, pattern) {
  return check(
    name,
    typeof text === 'string' && pattern.test(text),
    `expected to match ${String(pattern)}, saw ${JSON.stringify(typeof text === 'string' ? text.slice(0, 240) : text)}`,
  );
}

/** A case this rehearsal cannot observe yet, with the missing piece named. */
export function pending(name, detail) {
  results.push({ name, status: 'pending', detail });
  console.log(`PENDING  ${name}\n      ${detail}`);
}

export function note(line) {
  console.log(`      ${line}`);
}

export function section(title) {
  console.log(`\n${title}`);
}

export function countOf(haystack, needle) {
  return typeof haystack === 'string' && needle !== '' ? haystack.split(needle).length - 1 : 0;
}

export function tally() {
  return {
    pass: results.filter((row) => row.status === 'pass').length,
    fail: results.filter((row) => row.status === 'fail').length,
    pending: results.filter((row) => row.status === 'pending').length,
    total: results.length,
  };
}

export function failures() {
  return results.filter((row) => row.status === 'fail');
}

export function pendings() {
  return results.filter((row) => row.status === 'pending');
}

export function reset() {
  results.length = 0;
}
