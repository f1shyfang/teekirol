import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { ARTIFACT_MODE, PRIOR_ARTIFACT_LABEL, createExclusiveFile, priorArtifactAt } from './lib/exclusive-artifact.mjs';
import {
  extractPageMembers,
  isOrderedPrefix,
  sameOrderedMembers,
} from './lib/terminal-page-members.mjs';

/**
 * The two helpers the terminal repeat's membership comparison and its one artifact rest on.
 *
 * **Nothing here starts a process, opens a socket or reaches a service.** The page entities are
 * harmless synthetic JSON this file invents, and the artifact controls use one temporary directory of
 * this process's own, removed in a `finally`. There is no database, no installation, no network and no
 * runtime dependency: what the driver imports is what is exercised here.
 *
 * The controls are the ones the mounted claim needs, and each is stated as the failure it forbids:
 *
 *  * a two-member answer that really is the first two rows of the settled three, and the full three,
 *    are both accepted, so the journey's own prefix is not mistaken for a mismatch;
 *  * the same ids in a different order, a repeated member, a missing member and a right id under the
 *    wrong role are each rejected, so an equal length is never mistaken for an equal membership;
 *  * a page whose member is malformed — and one whose body is not this page at all, and one whose
 *    entity ran past the byte bound — is refused whole rather than compared short;
 *  * an id the contract spells in uppercase is well-formed and kept exactly as it arrived, so nothing
 *    here normalises a member into one the durable rows might not have written;
 *  * no field of a page other than the two allowlisted ones survives the extraction, so the text the
 *    entity carried is not retained anywhere a caller could report;
 *  * an occupied artifact path is a prior artifact for **every** kind of entry, a broken symlink
 *    included, and a refused path is left byte for byte as it was;
 *  * a free path is created exclusively and privately, and a second create at the same path neither
 *    overwrites the first nor claims to have written anything.
 */

const IDS = [
  '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
  '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e',
  '3c4d5e6f-7a8b-4c9d-0e1f-2a3b4c5d6e7f',
  '4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a',
];

/** The settled transcript this fixture compares against: one customer member, two assistant ones. */
const SETTLED = [
  { messageId: IDS[0], role: 'customer' },
  { messageId: IDS[1], role: 'assistant' },
  { messageId: IDS[2], role: 'assistant' },
];

/** One page entity of the public shape, with text and instants the extraction must not keep. */
function pageEntity(members) {
  return {
    messages: members.map((member, index) => ({
      messageId: member.messageId,
      role: member.role,
      createdAt: `2026-01-0${index + 1}T00:00:0${index}.000Z`,
      text: `SYNTHETIC-PAGE-TEXT-${index + 1}`,
    })),
    nextCursor: null,
  };
}

function encoded(body) {
  return Buffer.from(JSON.stringify(body), 'utf8');
}

/** One temporary directory, removed when the control that made it ends. */
function withScratch(work) {
  const root = mkdtempSync(join(tmpdir(), 'teekirol-terminal-evidence-'));
  try {
    return work(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('a two-member answer is the prefix it really is, and the full answer is the whole membership', () => {
  const two = extractPageMembers({ payload: encoded(pageEntity(SETTLED.slice(0, 2))) });
  const three = extractPageMembers({ payload: encoded(pageEntity(SETTLED)) });
  assert.deepEqual(two, SETTLED.slice(0, 2));
  assert.deepEqual(three, SETTLED);
  // The journey's own page can be two rows of the settled three, and the resumes' page is all three.
  assert.equal(isOrderedPrefix(two, SETTLED), true);
  assert.equal(isOrderedPrefix(three, SETTLED), true);
  assert.equal(sameOrderedMembers(three, SETTLED), true);
  assert.equal(sameOrderedMembers(two, SETTLED), false);
  // A prefix is never longer than what it is compared with, and an empty answer is not one.
  assert.equal(isOrderedPrefix(SETTLED, two), false);
  assert.equal(isOrderedPrefix([], SETTLED), false);
  assert.equal(isOrderedPrefix(two, []), false);
});

test('a different order, a repeated member, a missing one and a wrong role are all rejected', () => {
  const swapped = [SETTLED[1], SETTLED[0], SETTLED[2]];
  const repeated = [SETTLED[0], SETTLED[0], SETTLED[2]];
  const short = SETTLED.slice(0, 2);
  const wrongRole = [SETTLED[0], { messageId: IDS[1], role: 'customer' }, SETTLED[2]];
  assert.equal(sameOrderedMembers(swapped, SETTLED), false);
  assert.equal(isOrderedPrefix(swapped, SETTLED), false);
  assert.equal(sameOrderedMembers(repeated, SETTLED), false);
  assert.equal(isOrderedPrefix(repeated, SETTLED), false);
  assert.equal(sameOrderedMembers(short, SETTLED), false);
  assert.equal(sameOrderedMembers(wrongRole, SETTLED), false);
  assert.equal(isOrderedPrefix(wrongRole, SETTLED), false);
  // A right id under a role the durable row does not carry is a mismatch, not a partial match.
  assert.equal(sameOrderedMembers([SETTLED[0], SETTLED[1]], [SETTLED[0], SETTLED[2]]), false);
  // Two objects that only look alike are not two equal members.
  assert.equal(sameOrderedMembers([{ id: IDS[0], text: 'same' }], [{ id: IDS[0], text: 'same' }]), false);
  // Every member of the page's own role enum is a well-formed role, not only the two this fixture uses.
  const adviser = [{ messageId: IDS[3], role: 'adviser' }];
  assert.deepEqual(extractPageMembers({ payload: encoded({ messages: adviser }) }), adviser);
});

test('an id the contract spells in uppercase is kept exactly as the answer returned it', () => {
  const upper = { messageId: IDS[0].toUpperCase(), role: 'customer' };
  const members = extractPageMembers({ payload: encoded({ messages: [upper], nextCursor: null }) });
  assert.deepEqual(members, [upper]);
  assert.equal(members[0].messageId, IDS[0].toUpperCase());
  // Nothing is normalised, so the same letters in the other case are a different id rather than a match.
  assert.equal(sameOrderedMembers(members, [{ messageId: IDS[0], role: 'customer' }]), false);
  assert.equal(sameOrderedMembers([upper], members), true);
});

test('a malformed member, a foreign body and an entity past the bound are refused whole', () => {
  const valid = pageEntity(SETTLED);
  const cases = [
    // A member that is not an object, one missing an id, one with an id that is not a plain uuid, and
    // one whose role is not a member of the page's own enum: each refuses the whole extraction.
    { messages: [SETTLED[0], null, SETTLED[2]] },
    { messages: [{ role: 'customer' }, SETTLED[1], SETTLED[2]] },
    { messages: [{ messageId: 'not-a-uuid', role: 'customer' }] },
    { messages: [{ messageId: `${IDS[0]}0`, role: 'customer' }] },
    { messages: [{ messageId: IDS[0], role: 'Customer' }] },
    { messages: [{ messageId: IDS[0], role: 'operator' }] },
    { messages: [{ messageId: IDS[0], role: 42 }] },
    // Not this page at all: no `messages`, `messages` not a list, and a body that is not an object.
    { messages: null },
    { items: [] },
    [SETTLED[0]],
    'not json at all',
  ];
  for (const body of cases) {
    const payload = typeof body === 'string' ? Buffer.from(body, 'utf8') : encoded(body);
    assert.equal(extractPageMembers({ payload }), null);
  }
  // An entity whose byte counter ran past the relay's bound was not read whole: refused before parsing.
  assert.equal(extractPageMembers({ payload: encoded(valid), overflow: true }), null);
  // Nothing to read at all, and nothing a caller could mistake for a body.
  assert.equal(extractPageMembers({ payload: Buffer.alloc(0) }), null);
  assert.equal(extractPageMembers({ payload: undefined }), null);
  assert.equal(extractPageMembers(), null);
  // A well-formed empty page is an empty membership, not a refusal.
  assert.deepEqual(extractPageMembers({ payload: encoded({ messages: [], nextCursor: null }) }), []);
});

test('the extraction keeps exactly the id and the role, and nothing of the text', () => {
  const body = pageEntity(SETTLED);
  const members = extractPageMembers({ payload: encoded(body) });
  assert.deepEqual(members, SETTLED);
  for (const member of members) {
    assert.deepEqual(Object.keys(member).sort(), ['messageId', 'role']);
  }
  const kept = JSON.stringify(members);
  for (const original of body.messages) {
    assert.equal(kept.includes(original.text), false);
    assert.equal(kept.includes(original.createdAt), false);
  }
  assert.equal(kept.includes('SYNTHETIC-PAGE-TEXT'), false);
  assert.equal(kept.includes('2026-'), false);
  // The pairs are the caller's own objects: the entity it was given is never referenced back.
  assert.notEqual(members[0], body.messages[0]);
});

test('an occupied artifact path is a prior artifact of every kind, broken symlink included', () => {
  withScratch((root) => {
    const free = join(root, 'mounted-cli-terminal-observation.json');
    assert.deepEqual(priorArtifactAt(free), { present: false, kind: null });

    writeFileSync(free, 'earlier run\n', { mode: 0o600 });
    assert.deepEqual(priorArtifactAt(free), { present: true, kind: 'file' });
    // The entry is not read, opened, removed or replaced by the preflight itself.
    assert.equal(readFileSync(free, 'utf8'), 'earlier run\n');
    rmSync(free, { force: true });

    mkdirSync(free, { mode: 0o700 });
    assert.deepEqual(priorArtifactAt(free), { present: true, kind: 'directory' });
    rmSync(free, { recursive: true, force: true });

    // A symlink whose target does not exist has no target to stat, and is still an occupied path.
    symlinkSync(join(root, 'absent-target'), free);
    assert.deepEqual(priorArtifactAt(free), { present: true, kind: 'symlink' });
    assert.equal(statSync(root).isDirectory(), true);
    rmSync(free, { force: true });
  });
});

test('a prior artifact is refused and left untouched, and a free path is created privately once', () => {
  withScratch((root) => {
    const path = join(root, 'mounted-cli-terminal-observation.json');
    assert.equal(PRIOR_ARTIFACT_LABEL, 'fixture root prior artifact');

    // A stale artifact stays byte for byte as it was: the create answers with the refusal and no write.
    writeFileSync(path, '{"stale":true}\n', { mode: 0o600 });
    const before = readFileSync(path);
    assert.deepEqual(createExclusiveFile(path, '{"fresh":true}\n'), { created: false, reason: 'exists' });
    assert.deepEqual(readFileSync(path), before);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    rmSync(path, { force: true });

    // A free path is created exclusively, privately, with exactly the bytes the caller handed over.
    assert.deepEqual(createExclusiveFile(path, '{"fresh":true}\n'), { created: true, reason: null });
    assert.equal(readFileSync(path, 'utf8'), '{"fresh":true}\n');
    assert.equal(statSync(path).mode & 0o777, ARTIFACT_MODE);
    assert.equal(statSync(path).mode & 0o077, 0);
    assert.equal(statSync(path).isFile(), true);

    // The write race is the same refusal: a second create neither overwrites nor answers `created`.
    assert.deepEqual(createExclusiveFile(path, '{"second":true}\n'), { created: false, reason: 'exists' });
    assert.equal(readFileSync(path, 'utf8'), '{"fresh":true}\n');
  });
});
