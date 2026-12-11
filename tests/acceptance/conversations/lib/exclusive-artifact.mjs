/**
 * One fixed artifact path, refused when anything is already there and created exclusively when not.
 *
 * The terminal repeat keeps one bounded observation file inside a private root the operator names. That
 * root is read and never created, emptied or enumerated, so the only thing this run can do to it is add
 * its own file — and the honest way to do that is to refuse the run when the path it would write is
 * already occupied, whatever occupies it, and to create the file itself in a way that cannot replace
 * anything a previous run left.
 *
 * Two facts make that possible without a second look after the fact:
 *
 *  * `lstatSync` is the preflight. It answers for the entry itself rather than for a target, so a
 *    **broken symlink** is a prior artifact rather than an absent path, and a directory, a regular file
 *    and any other entry are each named for what they are. An entry that exists but cannot be inspected
 *    is refused too: the question "is this path free?" answered with an error is not a `yes`.
 *  * `flag: 'wx'` is the create. It fails with `EEXIST` rather than opening what is there, so a path
 *    that appeared between the preflight and the write is a refusal to overwrite and not a race this
 *    run wins. An exclusive create is also the whole reason mode `0600` needs no later `chmod`: the file
 *    is private from the instant it exists, so there is no window in which it was not.
 *
 * `PRIOR_ARTIFACT_LABEL` is the one fixed phrase a caller reports either refusal with, so a report never
 * has to describe the entry that blocked it, and the driver's precondition and the unit below name the
 * same fact in the same words.
 */
import { lstatSync, writeFileSync } from 'node:fs';

/** The one fixed label a refused artifact path is reported with, whoever reports it. */
export const PRIOR_ARTIFACT_LABEL = 'fixture root prior artifact';

/** The mode an exclusively created artifact is made with, from the instant it exists. */
export const ARTIFACT_MODE = 0o600;

/** One entry's own kind, as a bounded word a report may name. */
function kindOf(entry) {
  if (entry.isSymbolicLink()) return 'symlink';
  if (entry.isDirectory()) return 'directory';
  if (entry.isFile()) return 'file';
  return 'other';
}

/**
 * What is already at one artifact path, without following the entry and without creating anything.
 *
 * `present: false` is the only answer that permits a write, and it means exactly one thing: `lstat`
 * reported no entry. Every other outcome — a file, a directory, a symlink whose target does not exist,
 * any other kind of entry, or an entry this process could not inspect at all — is `present: true` with
 * a bounded kind. Nothing is read, opened, removed or replaced here.
 */
export function priorArtifactAt(path) {
  let entry;
  try {
    entry = lstatSync(path, { throwIfNoEntry: false });
  } catch {
    // Fail closed: an entry that exists and cannot be inspected is not a free path.
    return { present: true, kind: 'unreadable' };
  }
  if (entry === undefined || entry === null) return { present: false, kind: null };
  return { present: true, kind: kindOf(entry) };
}

/**
 * Create one file at a path that nothing else may already hold, privately, in a single operation.
 *
 * `wx` is expressed as the `flag` of the same call that writes the contents, so there is no instant in
 * which this run held a descriptor on a file it had not created — the two cannot be separated. A path
 * that already exists answers `{created: false, reason: 'exists'}` and is left exactly as it was; any
 * other failure is the caller's to see rather than something reported as a prior artifact.
 */
export function createExclusiveFile(path, contents) {
  try {
    writeFileSync(path, contents, { mode: ARTIFACT_MODE, flag: 'wx' });
  } catch (error) {
    if (error?.code === 'EEXIST') return { created: false, reason: 'exists' };
    throw error;
  }
  return { created: true, reason: null };
}
