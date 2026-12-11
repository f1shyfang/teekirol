# teekirol-conversations (Python preview)

Async Python client for the Teekirol Conversations preview HTTP API.

- Distribution `teekirol-conversations` `0.1.0`, imported as `teekirol_conversations`.
- Requires Python >= 3.12. The gated floor interpreter is CPython 3.12.16; a newer
  minor is exercised as a separate compatibility lane.
- Exactly one direct runtime requirement: `httpx>=0.28.1,<0.29` (locked seed `httpx==0.28.1`).
- No application, database, provider, Node or monorepo runtime dependency.

## Status of this batch

This is the distribution-staging batch. It delivers the buildable package skeleton,
the packaged authoritative contract resource, the hash-locked environment closures and
`tools/build_dist.py`. The async client, models, validators and errors are added by the
client batch; the resumable command-line entry point and the runnable example journey are
added by their own batches. The declared metadata already carries the console script
`teekirol-conversations-quickstart` and the executable example path
`examples/support_conversation.py`; until those batches land, the script and the example
body are not yet available.

Nothing here claims a tested server, a published registry release or a supported platform
beyond the lanes recorded in `locks/`.

## Install from a verified offline wheelhouse

The wheelhouses are not committed. Each lane has a reviewed inventory of allowed wheel
filenames and SHA-256 digests under `locks/`, and the hashed closures under
`locks/`. Populate a wheelhouse from the reviewed index, verify it, then install offline:

```sh
(cd "$WHEELHOUSE" && sha256sum -c "$REPO/packages/conversations-python/locks/wheels-py312-runtime.sha256")
"$DEV_PY" -I -m pip --isolated install --no-index --no-cache-dir --only-binary=:all: \
  --find-links "$WHEELHOUSE" --require-hashes -r "$DEV_LOCK" -r "$SDK_INSTALL_LOCK"
"$DEV_PY" -I -m pip check
```

## Build an artifact from an exact commit

`packages/conversations-python` never contains a tracked copy of the OpenAPI artifact.
`--commit` must be one full commit id and `--contract-blob` the pinned Git blob id of the
authoritative contract; `--contract-sha256` adds an optional independent digest gate on
the same bytes. The helper writes the regular-file blobs of that commit into a fresh,
non-existent external directory it creates itself (never into a sibling path, and it
refuses a target inside the checkout), then writes the contract bytes once at
`src/teekirol_conversations/openapi/v1.yaml`. Symlinks, submodules and any tracked copy
of the contract are rejected. `wheel-lock` then parses the wheel `RECORD` as CSV, requires
exactly one row per archive member with matching SHA-256 digest and size, proves that the
built wheel carries exactly the staged package resources, and writes an external
direct-file requirement with the computed wheel digest. Build artifacts only from a
stage: a wheel built straight from the checkout has no contract resource and fails
`tests/test_package.py`.

```sh
HELPER="packages/conversations-python/tools/build_dist.py"
export SOURCE_DATE_EPOCH="$(git show -s --format=%ct "$SDK_SHA")"
"$BUILD_PY" -I "$HELPER" stage --commit "$SDK_SHA" \
  --contract-blob "$CONTRACT_BLOB" --out "$STAGE"
"$BUILD_PY" -I -m build --no-isolation --wheel --outdir "$OUT" "$STAGE"
"$BUILD_PY" -I "$HELPER" wheel-lock --wheel-dir "$OUT" --stage "$STAGE" --out "$SDK_INSTALL_LOCK"
```

Artifact paths inside the wheel and sdist: `teekirol_conversations/__init__.py`,
`teekirol_conversations/_contract.py`, `teekirol_conversations/py.typed`,
`teekirol_conversations/openapi/v1.yaml`, `teekirol_conversations/README.md`,
`teekirol_conversations/examples/support_conversation.py`, package metadata and the
`teekirol-conversations-quickstart` console script. The sdist additionally carries the
same sources plus `pyproject.toml`.

## License posture

Internal preview. This repository and its packages are private, no owner-approved public
license text or SPDX grant exists for this distribution yet, so no license field and no
license classifier are declared. Dependency notices and licenses are recorded from the
actual locked artifacts in `locks/NOTICES.md`; public licensing and registry release are
separate owner decisions.
