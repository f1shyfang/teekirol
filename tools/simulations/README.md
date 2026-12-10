# Simulation harness

The offline runner behind the [pre-launch simulations specification](../../docs/simulations.md):
one approved release, one confined worker per synthetic ticket, one independently scored report.
This directory holds the pieces a maintainer installs outside the candidate checkout. It contains
no corpus, no report and no candidate code.

The release runs the reviewed v1 suite shapes (sanitized history, synthetic ticket and the fixed
defensive fixtures) and reports `schemaVersion: 1` rows and totals. Everything below is a local
operator procedure; nothing here needs network, pnpm or a live service.

## Prerequisites

- The pinned CPython 3.12.x installation tree, `uv`, a Node 22+ binary, `bubblewrap` and the
  reviewed `git`/`prlimit` binaries, all named by absolute path.
- The operator's **offline** wheel cache: the environment is installed from the checked-in
  hash lock with `--require-hashes`.
- Root or an administrator account for the ownership transfer. A protected release is owned by
  an administrator other than the operator; the bootstrap refuses to run before that transfer.
- Global Git identity is not needed: provisioning stages files through a private
  `GIT_INDEX_FILE` and writes them with `git write-tree` / `git commit-tree`, so no branch, tag
  or working index changes.

## Stage a protected release

An operator stages the release. An administrator installs it under separate ownership.

1. The operator makes a fresh stage directory it owns and runs the default provisioner into it.
   Provisioning checks the staged bytes without executing the stage.
2. The administrator installs those exact bytes in a fresh, protected `/opt/teekirol-sim`,
   ensures administrator ownership and clears every write bit on the whole tree.
3. The operator runs `bin/simulate --verify-only` from a trusted directory to prove the
   transfer, then runs suites.

```sh
stage=$(mktemp -d)/teekirol-sim
python3 tools/simulations/provision.py \
  --source "$PWD" \
  --release-dir "$stage" \
  --python /path/to/cpython-3.12.16/bin/python3.12 \
  --uv /path/to/uv \
  --node /path/to/node
```

- No `--test-seam`: the ordinary release has one entry, `bin/simulate`, and no gate seam. The
  ordinary invocation below, `--verify-only` included, is the documented one.
- `--stage-only` and `--protect` are compatibility aliases for the default. The ordinary
  approval records `protection.required = true` and `stage: awaiting_admin_transfer`. The
  entry refuses every ordinary invocation until the transfer happens.
- Provisioning copies the harness components, the approved catalog, the contract assets, the
  synthetic suites and the pinned runtime; writes the interpreter, environment, library and
  release digests; writes the approval; and proves the byte closure with its own code. It never
  executes the installed entry.
- Stage attestation is maintainer-side byte checking and never executes the stage:
  `python3 tools/simulations/provision.py --release-dir "$stage" --attest` recomputes the
  harness release commit from the staged bytes. Use the installed path to attest after transfer.
- Regenerate the lock only when the dependency set changes:
  `uv pip compile --offline --no-config --no-build --generate-hashes tools/simulations/runtime.in -o tools/simulations/runtime.lock`

## Administrator transfer

```sh
sudo install -d -o root -g root -m 0555 /opt/teekirol-sim
sudo cp -a "$stage"/. /opt/teekirol-sim/
sudo chown -R root:root /opt/teekirol-sim
sudo chmod -R a-w /opt/teekirol-sim
cd "$trusted_dir" && /opt/teekirol-sim/bin/simulate --verify-only
```

Mode bits alone are not a trust boundary: the owner of a file can restore them. The release
therefore has to be owned by someone other than the operator, no ancestor may be owned or
effectively writable by the operator, and neither the release root nor any entry may carry a
write bit. The launcher enforces that itself, with `find -uid`, `-writable` and `-perm /222`,
before it sources a release helper or starts the interpreter; the bootstrap decides the same
boundary again before any approved binary runs. Ancestors are judged by ownership and effective
write access only, so an ordinary administrator parent keeps its group bits. Protection covers
the separately pinned absolute runtime as well - the CPython tree, the offline environment, Node,
`bubblewrap`, `git`, `prlimit` and their libraries - and the relevant ancestors of those paths.

The verify document reports the owner, the ancestor owners, whether the operator could still
write and whether protection is enforced (`runtime.protection`) instead of asserting
read-only-ness it cannot prove. Until the transfer is done every invocation refuses with a
`preflight` document whose reason is `protection_required`.

## Run a suite

```sh
/opt/teekirol-sim/bin/simulate --approval /opt/teekirol-sim/approval.json \
  --repo "$local_repo" --candidate "$full_local_commit" \
  --suite "$sanitized_suite" --suite-sha256 "$reviewed_suite_sha256" --jobs 2
```

- `--suite` and `--suite-sha256` are required; `--jobs` accepts 1-4 (default 1). `--approval`,
  `--verify-only` and `--work-dir` are the only other accepted switches: the gate seam, the
  internal pins and `--keep-work` are refused before anything is read.
- `--work-dir` is optional. A run without it gets an owner-only `mkdtemp` tree under an
  app-owned private parent; it is removed when the run ends and its advisory lock marker keeps a
  second launch from reaping a live tree. A caller-supplied directory is used exactly as given:
  its mode is not changed and it is never removed. Recognized, owned, unlocked trees left behind
  by an uncatchable kill are reaped on the next launch.
- Read the one v1 document on stdout and the redacted summary on stderr. Exit 0 means every row
  passed, 1 a proven failure, 2 inconclusive. A case stops after its first observed mismatch and
  a prior proven failure survives interruption.
- For retained evidence, `umask 077` and a fresh private directory first, redirect stdout into it,
  validate the complete document before use, and delete the evidence after review.

## Historical integration matrix

The combined driver below is kept as the record of the reviewed integration run, not as a
current procedure: do not rerun it as part of an installation. `--test-seam` produces a
dedicated feasibility-only release in its own directory, and that release is reachable only
through `bin/simulate-gate` in the fixed modes the approval lists - it cannot admit an ordinary
run, `--verify-only` included, because `bin/simulate` refuses when the installed approval records
`testSeam.admission = feasibility_only`. A gate entry is explicitly distinct and test-only; it
is never installed over an ordinary release.

The driver lives outside `tests/acceptance`, so the Node acceptance runner's discovery never picks it up:

```sh
"$approved_node" tests/simulations-integration/run.mjs \
  --release /opt/teekirol-sim \
  --protected-release /opt/teekirol-sim \
  --require-protected
```

- `--release` is the installed entry under test; `--protected-release` adds the protected-release
  checks (owner, enforced protection, the documented command and a copied release that must not
  claim the protected state).
- `--work` is optional: without it the driver creates a fresh private directory it owns and
  removes only that (`--keep` retains it). `--repo` and `--base` override the derived checkout
  and baseline commit.
- The driver provisions disposable detached candidate repositories from the baseline commit's
  allowlisted blobs plus one controlled alteration. Nothing outside the work directory and the
  repository's own fixtures is written.
- Run `node tests/acceptance/run.mjs --quiet` separately, without simulator tooling on `PATH`, to
  confirm baseline acceptance discovery and the six pending launch gates are unaffected.

## Archived milestone 1 gate

The two-fixture gate belongs to the earlier milestone and is historical as well. It ran against
its original seam-enabled release using the catalog's two approved cases. The command below
is kept for reference.

```sh
python3 tools/simulations/gate/run_gate.py \
  --release /opt/teekirol-sim \
  --repo "$local_repo" --candidate "$full_local_commit" \
  --work-dir "$(mktemp -d)"
```

It drove the installed entries only: the two cases, the denial probes before the first turn and
after the final result, the withheld-receipt case, each resource bound, the entry refusals and a
tampered-release copy. Nothing here is a current installation step, and neither old driver is
rerun for an ordinary release.
