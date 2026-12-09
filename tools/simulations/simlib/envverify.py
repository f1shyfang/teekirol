"""Verification of everything the worker will execute, before it executes it.

The order is the guarantee. Every loadable byte - the pinned interpreter tree, its native
libraries, the loader, the dedicated site-packages tree, the Node binary, bubblewrap and Git
- is hashed and compared against the installed approval *first*. No version command, no
import and no child process runs until that whole closure has matched, because starting the
interpreter to ask its version would already have executed the unverified stdlib.

Distribution identity comes from each `METADATA` file rather than from `RECORD`, so an
installed distribution cannot make the verifier read an unapproved path out of its own
record. The exact bytes of the same tree are covered by the site-packages tree digest.

A tree digest also cannot be satisfied by the wrong owner: `protection_facts` reports who
owns the release and whether the running operator could still write it, which is what
separates a genuinely read-only installation from one whose mode bits the owner removed.
"""

from __future__ import annotations

import os
import re
import stat
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .fsx import HarnessError, digest_of_manifest, sha256_file, tree_manifest

MAX_VERSION_OUTPUT = 512
WRITE_BITS = stat.S_IWUSR | stat.S_IWGRP | stat.S_IWOTH


@dataclass
class RuntimeFacts:
    python_version: str = ""
    node_version: str = ""
    bwrap_version: str = ""
    git_version: str = ""
    distributions: list[dict[str, Any]] = field(default_factory=list)
    python_tree_digest: str = ""
    venv_tree_digest: str = ""
    protection: dict[str, Any] = field(default_factory=dict)

    def as_report(self) -> dict[str, Any]:
        return {
            "python": self.python_version,
            "node": self.node_version,
            "bwrap": self.bwrap_version,
            "git": self.git_version,
            "distributions": [f"{entry['name']}=={entry['version']}" for entry in self.distributions],
            "pythonTreeDigest": self.python_tree_digest,
            "venvTreeDigest": self.venv_tree_digest,
            "protection": dict(self.protection),
        }


def version_output(binary: str, arguments: list[str], *, environment: dict[str, str] | None = None) -> str:
    try:
        completed = subprocess.run(
            [binary, *arguments],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=30,
            check=False,
            env=environment or {"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise HarnessError(f"a pinned binary could not report its version: {type(error).__name__}") from error
    if completed.returncode != 0:
        raise HarnessError(f"a pinned binary exited {completed.returncode} when asked its version")
    return completed.stdout[:MAX_VERSION_OUTPUT].decode("utf-8", "replace").strip()


def _verify_tree(root: Path, expected: dict[str, Any], label: str) -> str:
    if not root.is_dir():
        raise HarnessError(f"the pinned {label} tree is missing")
    for entry in root.rglob("*"):
        if entry.is_symlink():
            raise HarnessError(f"the pinned {label} tree carries a symlink")
    manifest = tree_manifest(root)
    digest = digest_of_manifest(manifest)
    if digest != expected.get("treeDigest"):
        raise HarnessError(f"the pinned {label} tree does not match the approval")
    if len(manifest) != int(expected.get("files", -1)):
        raise HarnessError(f"the pinned {label} tree has an unexpected file count")
    return digest


def verify_python_tree(root: Path, expected: dict[str, Any]) -> str:
    """Hash the whole interpreter tree, then its binary, before it is ever executed."""
    digest = _verify_tree(root, expected, "interpreter")
    binary = root / str(expected.get("relativeBinary", "bin/python3.12"))
    if not binary.is_file():
        raise HarnessError("the pinned interpreter binary is missing")
    if sha256_file(binary) != expected.get("binarySha256"):
        raise HarnessError("the pinned interpreter binary does not match the approval")
    return digest


def python_version(root: Path, expected: dict[str, Any]) -> str:
    binary = root / str(expected.get("relativeBinary", "bin/python3.12"))
    reported = version_output(str(binary), ["-I", "-S", "-B", "-V"], environment={
        "PATH": "/usr/bin:/bin",
        "LC_ALL": "C",
        "PYTHONUSERBASE": "/no-user-site",
        "PYTHONDONTWRITEBYTECODE": "1",
    })
    version = reported.split()[-1] if reported else ""
    if version != expected.get("version"):
        raise HarnessError("the pinned interpreter reports an unexpected version")
    return version


def inventory_venv(venv: Path, locked: list[str]) -> list[dict[str, Any]]:
    """Installed identity from `METADATA`, compared to the hash-locked distribution set."""
    site = venv / "lib" / "python3.12" / "site-packages"
    if not site.is_dir():
        raise HarnessError("the pinned environment has no site-packages")
    installed: list[dict[str, Any]] = []
    for distribution in sorted(site.glob("*.dist-info")):
        metadata = distribution / "METADATA"
        if metadata.is_symlink() or not metadata.is_file():
            raise HarnessError("an installed distribution has no readable METADATA file")
        name = ""
        version = ""
        data = metadata.read_bytes()
        if len(data) > 1 << 20:
            raise HarnessError("an installed distribution has an oversized METADATA file")
        for line in data.decode("utf-8", "replace").splitlines():
            if line.startswith("Name: "):
                name = line[len("Name: ") :].strip().replace("_", "-").lower()
            elif line.startswith("Version: "):
                version = line[len("Version: ") :].strip()
        if not name or not version:
            raise HarnessError("an installed distribution does not name its version")
        installed.append({"name": name, "version": version})
    wanted = sorted(str(entry) for entry in locked)
    if sorted(f"{entry['name']}=={entry['version']}" for entry in installed) != wanted:
        raise HarnessError("the installed distributions are not the hash-locked set")
    return installed


def verify_binary(pin: dict[str, Any]) -> str:
    """Hash a pinned binary before it is executed, then read its version."""
    path = Path(str(pin["path"]))
    if path.is_symlink() or not path.is_file():
        raise HarnessError("a pinned binary is missing")
    if sha256_file(path) != pin["sha256"]:
        raise HarnessError("a pinned binary does not match the approval")
    return str(path)


def verify_libraries(pins: dict[str, str]) -> None:
    for path, expected in sorted(pins.items()):
        target = Path(path)
        if target.is_symlink() or not target.is_file():
            raise HarnessError("a pinned system library is missing")
        if sha256_file(target) != expected:
            raise HarnessError("a pinned system library does not match the approval")


def protection_facts(release_root: Path) -> dict[str, Any]:
    """Who owns the release and whether this operator could still change it."""
    operator = os.geteuid()
    owners: list[int] = []
    writable = False
    current = release_root.resolve()
    for candidate in [current, *current.parents]:
        info = candidate.stat()
        owners.append(info.st_uid)
        writable = writable or _operator_can_write(info, operator)
        if str(candidate) == "/":
            break
    return {
        "operatorUid": operator,
        "releaseOwnerUid": owners[0],
        "ancestorOwnerUids": owners[1:],
        "ownedByOperator": owners[0] == operator,
        "writableByOperator": writable,
        "enforced": owners[0] != operator and not writable,
    }


def _operator_can_write(info: os.stat_result, operator: int) -> bool:
    if operator == 0:
        return True
    if info.st_uid == operator:
        return bool(info.st_mode & stat.S_IWUSR)
    if info.st_gid in os.getgroups() or info.st_gid == os.getegid():
        return bool(info.st_mode & stat.S_IWGRP)
    return bool(info.st_mode & stat.S_IWOTH)


def verify_runtime(release_root: Path, approval: dict[str, Any]) -> RuntimeFacts:
    runtime = approval["runtime"]
    python_root = release_root / "runtime" / "python"
    venv_root = release_root / "runtime" / "venv"
    facts = RuntimeFacts()

    # -- bytes first: nothing below runs until this closure matches ------------------
    facts.python_tree_digest = verify_python_tree(python_root, runtime["python"])
    facts.venv_tree_digest = _verify_tree(venv_root, runtime["venv"], "site-packages")
    verify_libraries(runtime["libraries"])
    loader = Path(str(runtime["loader"]["path"]))
    if loader.is_symlink() or not loader.is_file():
        raise HarnessError("the pinned loader is missing")
    if sha256_file(loader) != runtime["loader"]["sha256"]:
        raise HarnessError("the pinned loader does not match the approval")
    node = verify_binary(runtime["node"])
    bwrap = verify_binary(runtime["bwrap"])
    git = verify_binary(runtime["git"])
    # The pinned wrapper that sets the hard limits before the sandbox executes.
    prlimit = verify_binary(runtime["prlimit"])

    # -- identity: names and versions from the installed metadata -------------------
    facts.distributions = inventory_venv(venv_root, list(approval["runtime"]["wheelSet"]))

    # -- now, and only now, an approved binary may run ------------------------------
    facts.python_version = python_version(python_root, runtime["python"])
    facts.node_version = version_output(node, ["--version"])
    if not facts.node_version.startswith(str(runtime["node"]["version"])):
        raise HarnessError("the pinned Node reports an unexpected version")
    facts.bwrap_version = version_output(bwrap, ["--version"])
    if not facts.bwrap_version.startswith(str(runtime["bwrap"]["version"])):
        raise HarnessError("the pinned bubblewrap reports an unexpected version")
    facts.git_version = version_output(git, ["--version"])
    if not facts.git_version.startswith(str(runtime["git"]["version"])):
        raise HarnessError("the pinned Git reports an unexpected version")
    prlimit_version = version_output(prlimit, ["--version"])
    if not prlimit_version.startswith(str(runtime["prlimit"]["version"])):
        raise HarnessError("the pinned prlimit reports an unexpected version")

    facts.protection = protection_facts(release_root)
    required = bool((approval.get("protection") or {}).get("required"))
    if required and not facts.protection["enforced"]:
        raise HarnessError("the release is not protected from the running operator")
    return facts


def assert_no_bytecode(root: Path) -> None:
    for path in root.rglob("*.pyc"):
        raise HarnessError(f"compiled bytecode is present in the runtime: {path.suffix}")


def parse_version(text: str) -> tuple[int, ...]:
    return tuple(int(part) for part in re.findall(r"\d+", text)[:3])


def assert_node_major(version: str, minimum: int) -> None:
    numbers = parse_version(version)
    if not numbers or numbers[0] < minimum:
        raise HarnessError(f"the pinned Node must be version {minimum} or newer")


def private_environment(extra: dict[str, str] | None = None) -> dict[str, str]:
    """A clean environment for a supervisor-side child process."""
    base = {"PATH": "/usr/bin:/bin", "LC_ALL": "C"}
    if extra:
        base.update(extra)
    return base
