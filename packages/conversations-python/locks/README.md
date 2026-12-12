# Reviewed distribution inputs, closures and inventories

Everything here is reviewed input for the `teekirol-conversations` build. The
wheelhouses themselves are never committed; only the closures and the exact allowed
artifact inventories are, so a reviewer can reconstruct and check them.

## Files

| File | Role |
| --- | --- |
| `runtime.in` | Direct runtime seed: `httpx==0.28.1` for the declared range `httpx>=0.28.1,<0.29`. |
| `dev.in` | Runtime closure plus `build==1.2.2.post1`, `hatchling==1.27.0`, `mypy==1.18.2`, `pytest==8.3.5`, `PyYAML==6.0.3`. |
| `assistant-fixture.in` | Seeded from `apps/ai-service/requirements.txt`: `fastapi==0.115.12`, `uvicorn[standard]==0.34.2`. |
| `bootstrap.lock` | The single approved bootstrap installer wheel, `pip==26.3`, with its SHA-256. |
| `runtime.lock`, `dev.lock`, `assistant-fixture.lock` | Full marker-selected, hash-locked closures. |
| `wheels-py312-<closure>.sha256`, `wheels-py314-<closure>.sha256` | The exact allowed filename/SHA-256 inventory for one lane and closure. |
| `toolchain.json` | Reviewed tool, interpreter, bootstrap and inventory facts, plus recorded lane differences. |
| `NOTICES.md` | Dependency licenses read from the actual wheel metadata. |

## Lanes

Both lanes are linux-x86_64 with glibc 2.43:

| Lane | Interpreter | Version | ABI |
| --- | --- | --- | --- |
| `py312` | realpath of `python3.12`, the runtime-pinned CPython build | 3.12.16 | `cpython-312-x86_64-linux-gnu` |
| `py314` | `/usr/bin/python3.14` | 3.14.4 | `cpython-314-x86_64-linux-gnu` |

Both lanes resolved every closure to the same versions and the same full hash sets, so
one lock per closure is reviewed and used by both. What differs per lane is the wheel
that satisfies it: `mypy`, `PyYAML`, `pydantic-core`, `uvloop`, `httptools` and
`websockets` build ABI-specific wheels, and each lane's inventory pins the filename and
digest its own download produced. The `runtime` inventory is identical on both lanes
because every runtime wheel is `py3-none-any`. `assistant-fixture` takes `PyYAML 6.0.4`
transitively while `dev` pins `6.0.3`; the closures never share an environment.

## Procedure (approved plan, executed from a clean environment with `set -eu` and `set -o pipefail`)

Bootstrap each new gate venv from the reviewed installer wheel before anything else:

```sh
(cd "$BOOTSTRAP_WHEELHOUSE" && sha256sum -c "$APPROVED_BOOTSTRAP_MANIFEST")
"$GATE_PYTHON" -I -m venv --without-pip "$GATE_VENV"
GATE_PY="$GATE_VENV/bin/python"
"$UV_BIN" pip install --no-config --offline --no-cache --no-python-downloads \
  --python "$GATE_PY" --no-index --only-binary :all: --require-hashes \
  --find-links "$BOOTSTRAP_WHEELHOUSE" -r locks/bootstrap.lock
"$GATE_PY" -I -c 'import os,pip,platform,sys; assert os.path.samefile(sys._base_executable,sys.argv[1]) and platform.python_version()==sys.argv[2] and pip.__version__=="26.3" and sys.prefix!=sys.base_prefix' "$GATE_PYTHON" "$EXPECTED_VERSION"
"$GATE_PY" -I -m pip check
```

Re-resolve and download a closure for one lane (network is allowed only here):

```sh
"$UV_BIN" pip compile --no-config --no-python-downloads --python "$GATE_PY" \
  --generate-hashes --only-binary :all: --index-url https://pypi.org/simple \
  locks/<closure>.in -o "$LOCK_FILE"
"$GATE_PY" -I -m pip --isolated download --index-url https://pypi.org/simple \
  --only-binary=:all: --require-hashes -r "$LOCK_FILE" --dest "$WHEELHOUSE"
(cd "$WHEELHOUSE" && sha256sum *.whl | LC_ALL=C sort -k2) > locks/wheels-<lane>-<closure>.sha256
```

Every digest in a produced inventory must already be an approved hash of that closure's
lock, and the wheelhouse must contain nothing else; review both before consuming it.
Then consume it with networking off:

```sh
(cd "$WHEELHOUSE" && sha256sum -c "$REPO/packages/conversations-python/locks/wheels-<lane>-<closure>.sha256")
"$GATE_PY" -I -m pip --isolated install --no-index --no-cache-dir --only-binary=:all: \
  --find-links "$WHEELHOUSE" --require-hashes -r locks/<closure>.lock
"$GATE_PY" -I -m pip check
```

Do not edit a lock by hand. Replace an incompatible seed only with a re-resolved,
re-reviewed closure of the affected environment, and record the reason.
