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
That decision is not advisory and it does not depend on what an approval record claims:
every ordinary run, including `--verify-only`, requires an administrator-owned release whose
ancestors, entries and approved external runtime paths the operator cannot write. It is also
the first thing `verify_runtime` decides, before a single approved binary is executed - a
version query is already execution.
"""

from __future__ import annotations

import os
import re
import stat
import subprocess
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .fsx import HarnessError, digest_of_manifest, sha256_file, tree_manifest

MAX_VERSION_OUTPUT = 512
WRITE_BITS = stat.S_IWUSR | stat.S_IWGRP | stat.S_IWOTH

#: A metadata reader and an effective-access oracle. Production reads the live inode and asks
#: the kernel; the focused tests pass inert doubles so an ownership boundary is decided from
#: fabricated metadata instead of from a real transfer.
StatOf = Callable[[Path], os.stat_result]
WritableOf = Callable[[Path], bool]

#: The approval's pins for the external paths the worker executes, one pin per field.
PINNED_PATH_FIELDS = ("node", "bwrap", "git", "prlimit", "loader")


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


def _observed(path: Path) -> os.stat_result:
    """The path's own inode, never the inode a symlink points at."""
    return path.lstat()


def _operator_can_write(path: Path) -> bool:
    """Effective write access as the running operator, POSIX ACLs included.

    `os.access` asks the kernel with the effective ids, so ownership, group membership, an
    ACL entry, a capability or a read-only mount are all part of the answer. Decoding mode
    bits here could only approximate that, and approximating it is what lets an operator
    write a tree whose bits say they cannot.
    """
    return os.access(path, os.W_OK, effective_ids=True)


def _chain(path: Path) -> list[Path]:
    """A path and every ancestor, both as written and as resolved, ending at the root once.

    An approved external runtime path may be reached through a symlinked directory, so the
    lexical path and the canonical one are both part of the boundary: replacing either would
    replace the binary the worker executes.
    """
    chain: list[Path] = []
    for start in (path, Path(path).resolve()):
        for step in (start, *start.parents):
            if step not in chain:
                chain.append(step)
            if str(step) == "/":
                break
    return chain


def _controlled(path: Path, stat_of: StatOf, operator: int, writable_of: WritableOf) -> bool:
    """Whether the operator could still change this path.

    Two questions, and either is enough to refuse: they own the inode, so they can restore
    the write bits they removed, or the kernel says they can write it now - which is what
    covers a POSIX ACL entry the mode bits do not show.
    """
    try:
        if stat_of(path).st_uid == operator:
            return True
        return writable_of(path)
    except OSError:
        # A path that cannot be inspected at all is named by the byte verification that
        # follows; it is not silently counted as outside the operator's reach either.
        return False


def _entries(root: Path) -> list[Path]:
    """Every entry under the release, refusing an enumeration that could not be completed.

    `os.walk` drops a directory it cannot read unless an error handler raises, and a release
    the operator can hide part of is not a boundary. There is deliberately no caller here
    that tolerates the error: an incomplete answer is a refusal.
    """

    def failed(error: OSError) -> None:
        raise HarnessError("the release tree could not be enumerated") from error

    found: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(root, onerror=failed):
        found.extend(Path(dirpath) / name for name in dirnames + filenames)
    return found


def protection_facts(
    release_root: Path,
    runtime: dict[str, Any] | None = None,
    *,
    operator: int | None = None,
    stat_of: StatOf | None = None,
    writable_of: WritableOf | None = None,
) -> dict[str, Any]:
    """Who owns the release and whether this operator could still change it.

    The six fields are the closed set the verify and provenance schemas allow, so the whole
    boundary decision has to fit in `enforced`. Mode bits alone are not that decision: the
    owner of a file can restore them, an operator-writable ancestor can replace the release
    directory, a symlink or another non-regular entry can point the load path somewhere else
    and a pinned runtime path the operator can write can be swapped under an unchanged
    release. `enforced` therefore holds only when the release is a directory somebody else
    owns, no ancestor or entry is owned or effectively writable by the operator, neither the
    release root nor any entry carries a write bit, no entry is irregular, the enumeration
    completed and every approved external runtime path is outside anything the operator can
    write. Ancestors are judged by ownership and effective write access alone: an ordinary
    administrator parent keeps its group bits and is still not the operator's.

    `stat_of` and `writable_of` exist so the focused tests can decide the boundary from inert
    metadata and a fabricated access oracle; production always reads the live inodes and asks
    the kernel as the running operator.
    """
    running = os.geteuid() if operator is None else operator
    stat_one = stat_of or _observed
    can_write = writable_of or _operator_can_write
    root = release_root.resolve()
    chain = _chain(release_root)
    release_info = stat_one(release_root)
    ancestors = [stat_one(step).st_uid for step in chain[1:]]
    controlled = any(_controlled(step, stat_one, running, can_write) for step in chain)
    controlled_entries = 0
    write_bits = 0
    irregular = 0
    for entry in _entries(root):
        info = stat_one(entry)
        if info.st_mode & WRITE_BITS:
            write_bits += 1
        if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
            irregular += 1
        if _controlled(entry, stat_one, running, can_write):
            controlled_entries += 1
    runtime_controlled = any(
        _controlled(step, stat_one, running, can_write)
        for recorded in pinned_runtime_paths(runtime)
        for step in _chain(Path(recorded))
    )
    return {
        "operatorUid": running,
        "releaseOwnerUid": release_info.st_uid,
        "ancestorOwnerUids": ancestors,
        "ownedByOperator": release_info.st_uid == running,
        "writableByOperator": controlled or controlled_entries > 0 or runtime_controlled,
        "enforced": (
            stat.S_ISDIR(release_info.st_mode)
            and not release_info.st_mode & WRITE_BITS
            and not controlled
            and controlled_entries == 0
            and write_bits == 0
            and irregular == 0
            and not runtime_controlled
        ),
    }


def pinned_runtime_paths(runtime: dict[str, Any] | None) -> list[str]:
    """Every approved external path the worker executes, from the approval's own pins."""
    runtime = runtime if isinstance(runtime, dict) else {}
    paths: list[str] = []
    for name in PINNED_PATH_FIELDS:
        pin = runtime.get(name)
        if isinstance(pin, dict) and str(pin.get("path", "")):
            paths.append(str(pin["path"]))
    libraries = runtime.get("libraries")
    if isinstance(libraries, dict):
        paths.extend(str(path) for path in libraries)
    return sorted(set(paths))


def verify_runtime(
    release_root: Path,
    approval: dict[str, Any],
    *,
    require_protection: bool = True,
) -> RuntimeFacts:
    """Verify the administrator boundary, then every loadable byte, then identity.

    The boundary is decided first because everything below it can execute: hashing the
    pinned trees is harmless, but asking the interpreter, Node, bubblewrap, Git or prlimit
    for its version starts an approved binary, and starting one inside a closure the operator
    could still write would execute bytes nobody approved.

    `require_protection` is True for every ordinary invocation and for `--verify-only`: an
    approval that omits the protection record, records it as optional or records it as false
    changes nothing. Only the separately installed, explicitly approved feasibility entry
    passes False, and even then the facts are reported rather than assumed.
    """
    runtime = approval["runtime"]
    python_root = release_root / "runtime" / "python"
    venv_root = release_root / "runtime" / "venv"
    facts = RuntimeFacts()

    # -- the administrator boundary first: nothing below may execute inside it ------
    facts.protection = protection_facts(release_root, runtime)
    if require_protection and not facts.protection["enforced"]:
        raise HarnessError("the release is not protected from the running operator")

    # -- bytes next: nothing below runs until this closure matches -------------------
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
