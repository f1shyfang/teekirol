#!/usr/bin/env python3
"""Staging and wheel-locking helper for the Conversations Python SDK distribution.

Two commands, both stdlib-only so they can run under ``python -I`` in any lane:

``stage``
    Export the regular-file blobs that one exact commit tracks under
    ``packages/conversations-python`` into a *fresh, non-existent* external
    directory, then write that commit's authoritative OpenAPI artifact into the
    exported package data at ``src/teekirol_conversations/openapi/v1.yaml``. The
    commit argument must be a full object id, the contract path must be a regular
    blob whose pinned blob id matches ``--contract-blob``, and the copied bytes
    are checked against the blob id and against an optional independent
    ``--contract-sha256`` gate. Each exported blob is written directly from its
    Git object under ``packages/conversations-python/...`` relative to the stage
    root, so nothing is ever created beside the stage directory and no checkout,
    symlink, submodule or hand-maintained copy of the YAML can enter it.

``wheel-lock``
    Require exactly one built SDK wheel, prove that its package directory holds
    exactly the staged package-source files plus the project's declared
    force-include artifacts with identical bytes, prove that the packaged
    contract matches the stage byte for byte, and then write an external
    direct-file requirement carrying the computed wheel SHA-256 for
    ``pip install --require-hashes``. The wheel RECORD is parsed as CSV, must
    hold exactly one row per archive member, and every row must carry the
    URL-safe base64 SHA-256 digest and byte size of that member.
"""

from __future__ import annotations

import argparse
import base64
import csv
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import tomllib
import zipfile
from pathlib import Path
from typing import Any

REPO_PATH = "packages/conversations-python"
CONTRACT_PATH = "packages/conversations/openapi/v1.yaml"
CONTRACT_STAGE_PATH = "src/teekirol_conversations/openapi/v1.yaml"
CONTRACT_PACKAGE_PATH = "teekirol_conversations/openapi/v1.yaml"
PACKAGE_SOURCE_DIR = "src/teekirol_conversations"
OBJECT_FORMAT_LENGTH = {"sha1": 40, "sha256": 64}
REGULAR_MODES = {"100644": 0o644, "100755": 0o755}
MYSELF = Path(__file__).resolve()


class HelperError(Exception):
    """A staging or locking invariant was violated."""


def log(message: str) -> None:
    print(message, file=sys.stderr)


def git(repo: Path, *arguments: str, text: bool = True) -> Any:
    completed = subprocess.run(
        ["git", "-C", str(repo), *arguments],
        capture_output=True,
        check=False,
    )
    if completed.returncode != 0:
        detail = completed.stderr.decode("utf-8", "replace").strip()
        raise HelperError(f"git {' '.join(arguments)} failed: {detail}")
    return completed.stdout.decode("utf-8").strip() if text else completed.stdout


def repo_root(explicit: str | None) -> Path:
    root = Path(explicit).resolve() if explicit else MYSELF.parents[3]
    if not (root / "packages" / "conversations" / "openapi" / "v1.yaml").is_file():
        raise HelperError(f"{root} is not the repository root of this package")
    toplevel = Path(git(root, "rev-parse", "--show-toplevel")).resolve()
    if toplevel != root:
        raise HelperError(f"not the top of a Git work tree: {root} (top is {toplevel})")
    return root


def sha256_bytes(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()


def sha256_file(path: Path) -> str:
    return sha256_bytes(path.read_bytes())


def pin_object_id(repo: Path, value: str, what: str) -> str:
    """Require ``value`` to be one exact, full object id of this repository."""
    length = OBJECT_FORMAT_LENGTH.get(git(repo, "rev-parse", "--show-object-format"))
    if length is None:
        raise HelperError("unsupported Git object format")
    if not re.fullmatch(f"[0-9a-f]{{{length}}}", value):
        raise HelperError(f"{what} must be one full {length}-character object id, got {value!r}")
    return value


def resolve_commit(repo: Path, value: str) -> str:
    """Accept only the exact target revision, never a name or abbreviation."""
    pinned = pin_object_id(repo, value, "--commit")
    try:
        resolved = git(repo, "rev-parse", "--verify", f"{pinned}^{{commit}}")
    except HelperError as error:
        raise HelperError(f"--commit {pinned} is not a commit in this repository") from error
    if resolved != pinned:
        raise HelperError(f"--commit {pinned} resolves to {resolved}")
    return resolved


def describe_tree(root: Path) -> list[dict[str, Any]]:
    entries = []
    for path in sorted(root.rglob("*")):
        if path.is_symlink():
            raise HelperError(f"stage contains a link: {path}")
        if path.is_dir():
            continue
        entries.append(
            {
                "path": path.relative_to(root).as_posix(),
                "size": path.stat().st_size,
                "mode": oct(path.stat().st_mode & 0o777),
                "sha256": sha256_file(path),
            }
        )
    return entries


def tracked_blobs(repo: Path, commit: str) -> list[tuple[str, str, int]]:
    """Return ``(relative path, blob id, file mode)`` for regular tracked files."""
    raw = git(repo, "ls-tree", "-r", "-z", "--full-tree", commit, "--", REPO_PATH, text=False)
    prefix = f"{REPO_PATH}/"
    entries: list[tuple[str, str, int]] = []
    seen: dict[str, str] = {}
    for record in raw.split(b"\0"):
        if not record:
            continue
        metadata, separator, raw_path = record.partition(b"\t")
        if not separator:
            raise HelperError(f"unparsable tree entry: {record!r}")
        fields = metadata.decode("ascii").split(" ")
        if len(fields) != 3:
            raise HelperError(f"unparsable tree entry: {record!r}")
        mode, object_type, blob = fields
        path = raw_path.decode("utf-8")
        if not path.startswith(prefix):
            raise HelperError(f"tree entry outside {REPO_PATH}: {path}")
        if path in seen:
            raise HelperError(f"{commit} lists {path} twice")
        seen[path] = mode
        if object_type != "blob":
            raise HelperError(f"{path} is a {object_type}, not a regular file")
        if mode not in REGULAR_MODES:
            raise HelperError(f"{path} has non-regular mode {mode}")
        if path in (
            f"{REPO_PATH}/{CONTRACT_STAGE_PATH}",
            f"{REPO_PATH}/{PACKAGE_SOURCE_DIR}/openapi",
        ) or path.startswith(f"{REPO_PATH}/{PACKAGE_SOURCE_DIR}/openapi/"):
            raise HelperError(f"package tracks its own contract copy: {path}")
        entries.append((path[len(prefix) :], blob, REGULAR_MODES[mode]))
    if not entries:
        raise HelperError(f"{commit} tracks nothing under {REPO_PATH}")
    return entries


def read_blobs(repo: Path, blobs: list[str]) -> dict[str, bytes]:
    """Read every blob id in one ``git cat-file --batch``, rejecting any mismatch."""
    request = "".join(f"{blob}\n" for blob in blobs).encode("ascii")
    completed = subprocess.run(
        ["git", "-C", str(repo), "cat-file", "--batch"],
        input=request,
        capture_output=True,
        check=False,
    )
    if completed.returncode != 0:
        detail = completed.stderr.decode("utf-8", "replace").strip()
        raise HelperError(f"git cat-file --batch failed: {detail}")
    stream = io.BytesIO(completed.stdout)
    contents: dict[str, bytes] = {}
    for blob in blobs:
        header = stream.readline().decode("ascii", "replace").split()
        if len(header) != 3 or header[1] != "blob":
            raise HelperError(f"blob {blob} is missing or not a blob: {' '.join(header)}")
        if header[0] != blob:
            raise HelperError(f"blob {blob} resolved to {header[0]}")
        size = int(header[2])
        payload = stream.read(size)
        if len(payload) != size:
            raise HelperError(f"blob {blob} is truncated")
        if stream.read(1) != b"\n":
            raise HelperError(f"blob {blob} has no batch terminator")
        contents[blob] = payload
    return contents


def contract_blob(repo: Path, commit: str, expected: str) -> str:
    """Require the pinned, regular-blob contract entry at ``commit``."""
    raw = git(repo, "ls-tree", "-z", commit, "--", CONTRACT_PATH, text=False)
    entries = [record for record in raw.split(b"\0") if record]
    if len(entries) != 1:
        raise HelperError(f"{commit} has no single tree entry for {CONTRACT_PATH}")
    metadata, _, raw_path = entries[0].partition(b"\t")
    fields = metadata.decode("ascii").split(" ")
    if len(fields) != 3 or raw_path.decode("utf-8") != CONTRACT_PATH:
        raise HelperError(f"unparsable tree entry for {CONTRACT_PATH}")
    mode, object_type, blob = fields
    if object_type != "blob" or mode not in REGULAR_MODES:
        raise HelperError(f"{CONTRACT_PATH} is a {mode} {object_type}, not a regular file")
    if blob != expected:
        raise HelperError(f"contract blob at {commit} is {blob}, expected {expected}")
    return blob


def stage_file(root: Path, relative: str, payload: bytes, mode: int, epoch: int) -> None:
    """Create one staged file, never overwriting an existing entry."""
    target = root / relative
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
    except OSError as error:
        raise HelperError(f"cannot create the parent of {relative}: {error}") from error
    if target.is_symlink() or target.exists():
        raise HelperError(f"stage already holds {relative}")
    with target.open("xb") as handle:
        handle.write(payload)
    target.chmod(mode)
    os.utime(target, (epoch, epoch))
    if target.read_bytes() != payload:
        raise HelperError(f"staged bytes for {relative} changed after writing")


def command_stage(arguments: argparse.Namespace) -> int:
    repo = repo_root(arguments.repo)
    commit = resolve_commit(repo, arguments.commit)
    expected_blob = pin_object_id(repo, arguments.contract_blob, "--contract-blob")
    blob = contract_blob(repo, commit, expected_blob)
    contract_bytes = read_blobs(repo, [blob])[blob]
    contract_sha256 = sha256_bytes(contract_bytes)
    if arguments.contract_sha256 and contract_sha256 != arguments.contract_sha256:
        raise HelperError(
            f"contract blob {blob} has sha256 {contract_sha256}, "
            f"expected {arguments.contract_sha256}"
        )

    entries = tracked_blobs(repo, commit)
    blobs = sorted({entry[1] for entry in entries} | {blob})
    contents = read_blobs(repo, blobs)

    out = Path(arguments.out).resolve()
    if out == repo or out.is_relative_to(repo):
        raise HelperError(f"stage directory must be external to {repo}: {out}")
    if out.exists():
        raise HelperError(f"stage directory is not fresh: {out}")
    out.mkdir(parents=True)
    # Pin every staged entry to the commit time so two independent stages of the
    # same commit are identical in bytes, mode and timestamp.
    epoch = int(git(repo, "show", "-s", "--format=%ct", commit))
    for relative, entry_blob, mode in entries:
        stage_file(out, relative, contents[entry_blob], mode, epoch)
    stage_file(out, CONTRACT_STAGE_PATH, contract_bytes, REGULAR_MODES["100644"], epoch)

    staged_files = sorted(describe_tree(out), key=lambda item: item["path"])
    expected_files = sorted([relative for relative, _, _ in entries] + [CONTRACT_STAGE_PATH])
    actual_files = [item["path"] for item in staged_files]
    if actual_files != expected_files:
        missing = sorted(set(expected_files) - set(actual_files))
        extra = sorted(set(actual_files) - set(expected_files))
        raise HelperError(f"stage does not match the tracked tree: missing={missing} extra={extra}")
    staged_sizes = {item["path"]: item["size"] for item in staged_files}
    for relative, entry_blob, _ in entries:
        if staged_sizes[relative] != len(contents[entry_blob]):
            raise HelperError(f"staged size for {relative} differs from blob {entry_blob}")
    if (out / CONTRACT_STAGE_PATH).read_bytes() != contract_bytes:
        raise HelperError(f"copied contract bytes differ from blob {blob}")

    record = {
        "commit": commit,
        "commitTime": str(epoch),
        "packagePath": REPO_PATH,
        "trackedFileCount": len(entries),
        "contractPath": CONTRACT_PATH,
        "contractBlob": blob,
        "contractSha256": contract_sha256,
        "contractStagePath": CONTRACT_STAGE_PATH,
        "stage": str(out),
        "files": staged_files,
    }
    if arguments.record:
        Path(arguments.record).write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    log(
        f"staged {record['trackedFileCount']} tracked files from {commit} into {out} "
        f"with contract blob {blob} sha256 {contract_sha256}"
    )
    print(json.dumps(record, indent=2))
    return 0


def read_record(record_text: str, archive_names: set[str]) -> dict[str, dict[str, str]]:
    """Parse the wheel RECORD as CSV into one row per archive member."""
    rows: dict[str, dict[str, str]] = {}
    for fields in csv.reader(io.StringIO(record_text)):
        if not fields:
            continue
        if len(fields) != 3:
            raise HelperError(f"RECORD row has {len(fields)} fields, expected 3: {fields!r}")
        member, digest, size = fields
        if member in rows:
            raise HelperError(f"RECORD lists {member} twice")
        algorithm, separator, value = digest.partition("=")
        if digest and not separator:
            raise HelperError(f"RECORD digest for {member} is not an algorithm=value pair")
        rows[member] = {"algorithm": algorithm, "value": value, "size": size}
    surplus = sorted(set(rows) - archive_names)
    if surplus:
        raise HelperError(f"RECORD names members the wheel lacks: {surplus}")
    return rows


def record_digest(digest_bytes: bytes) -> str:
    return base64.urlsafe_b64encode(digest_bytes).decode("ascii").rstrip("=")


def command_wheel_lock(arguments: argparse.Namespace) -> int:
    wheel_dir = Path(arguments.wheel_dir).resolve()
    stage = Path(arguments.stage).resolve()
    wheels = sorted(wheel_dir.glob("*.whl"))
    if len(wheels) != 1:
        raise HelperError(f"expected exactly one wheel in {wheel_dir}, found {len(wheels)}")
    wheel = wheels[0]
    project = tomllib.loads((stage / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    name, version = project["name"], project["version"]
    expected_prefix = name.replace("-", "_") + "-" + version

    with zipfile.ZipFile(wheel) as archive:
        names = [item.filename for item in archive.infolist() if not item.is_dir()]
        counted: dict[str, int] = {}
        for member in names:
            counted[member] = counted.get(member, 0) + 1
        duplicates = sorted(member for member, count in counted.items() if count > 1)
        if duplicates:
            raise HelperError(f"wheel repeats archive member names: {duplicates}")
        members = {item.filename: item for item in archive.infolist() if not item.is_dir()}
        dist_info = f"{expected_prefix}.dist-info"
        metadata_name = f"{dist_info}/METADATA"
        if metadata_name not in members:
            raise HelperError(f"wheel has no {metadata_name}")
        metadata_text = archive.read(metadata_name).decode("utf-8")
        if f"Name: {name}\n" not in metadata_text or f"Version: {version}\n" not in metadata_text:
            raise HelperError(f"wheel metadata does not declare {name} {version}")

        staged_package_files = {}
        for path in sorted((stage / PACKAGE_SOURCE_DIR).rglob("*")):
            if path.is_file():
                relative = path.relative_to(stage / PACKAGE_SOURCE_DIR).as_posix()
                staged_package_files[f"teekirol_conversations/{relative}"] = {
                    "bytes": path.read_bytes(),
                    "source": path.relative_to(stage).as_posix(),
                }
        if CONTRACT_PACKAGE_PATH not in staged_package_files:
            raise HelperError(f"stage has no {CONTRACT_STAGE_PATH}")
        # Declared artifact paths outside the package source (README, example) are
        # mapped into the wheel by the project's own force-include table.
        force_include = (
            tomllib.loads((stage / "pyproject.toml").read_text(encoding="utf-8"))
            .get("tool", {})
            .get("hatch", {})
            .get("build", {})
            .get("targets", {})
            .get("wheel", {})
            .get("force-include", {})
        )
        for source, member in sorted(force_include.items()):
            staged = stage / source
            if not staged.is_file():
                raise HelperError(f"force-include source is not staged: {source}")
            if member in staged_package_files:
                raise HelperError(f"force-include target {member} is declared twice")
            staged_package_files[member] = {
                "bytes": staged.read_bytes(),
                "source": source,
            }
        packaged = {m for m in members if m.startswith("teekirol_conversations/")}
        missing = sorted(set(staged_package_files) - packaged)
        surplus = sorted(packaged - set(staged_package_files))
        if missing or surplus:
            raise HelperError(
                f"wheel package resources differ from stage: missing={missing} surplus={surplus}"
            )
        for member, entry in staged_package_files.items():
            if archive.read(member) != entry["bytes"]:
                raise HelperError(f"wheel member {member} differs from staged {entry['source']}")

        contract_bytes = staged_package_files[CONTRACT_PACKAGE_PATH]["bytes"]
        contract_sha256 = sha256_bytes(contract_bytes)
        if arguments.contract_sha256 and contract_sha256 != arguments.contract_sha256:
            raise HelperError(
                f"packaged contract sha256 is {contract_sha256}, "
                f"expected {arguments.contract_sha256}"
            )
        record_name = f"{dist_info}/RECORD"
        if record_name not in members:
            raise HelperError(f"wheel has no {record_name}")
        rows = read_record(archive.read(record_name).decode("utf-8"), set(names))
        if record_name not in rows:
            raise HelperError(f"RECORD does not list {record_name}")
        for member in names:
            if member == record_name:
                continue
            if member not in rows:
                raise HelperError(f"RECORD has no entry for {member}")
            payload = archive.read(member)
            row = rows[member]
            if row["algorithm"] != "sha256":
                raise HelperError(f"RECORD digest for {member} is not sha256")
            if row["value"] != record_digest(hashlib.sha256(payload).digest()):
                raise HelperError(f"RECORD digest for {member} does not match its bytes")
            if row["size"] != str(len(payload)):
                raise HelperError(f"RECORD size for {member} does not match its bytes")

    wheel_sha256 = sha256_file(wheel)
    requirement = (
        "# Generated by packages/conversations-python/tools/build_dist.py wheel-lock.\n"
        "# Direct local wheel requirement for the built Conversations Python SDK preview.\n"
        f"# wheel: {wheel.name}\n"
        f"# size: {wheel.stat().st_size}\n"
        f"# contract-sha256: {contract_sha256}\n"
        f"# contract-path: {CONTRACT_STAGE_PATH}\n"
        f"{name} @ {wheel.as_uri()} \\\n"
        f"    --hash=sha256:{wheel_sha256}\n"
    )
    out = Path(arguments.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(requirement, encoding="utf-8")
    log(f"locked {wheel.name} sha256 {wheel_sha256} contract {contract_sha256} into {out}")
    print(requirement, end="")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    stage = subparsers.add_parser("stage", help="export the tracked package from one commit")
    stage.add_argument("--commit", required=True, help="exact full commit id to export")
    stage.add_argument(
        "--contract-blob", required=True, help="pinned Git blob id of the contract"
    )
    stage.add_argument(
        "--contract-sha256",
        default="",
        help="optional independent digest gate for the contract bytes",
    )
    stage.add_argument(
        "--out", required=True, help="fresh, non-existent external stage directory"
    )
    stage.add_argument("--record", default="", help="optional path for the stage record")
    stage.add_argument("--repo", default="", help="repository root (defaults to this checkout)")
    stage.set_defaults(handler=command_stage)

    lock = subparsers.add_parser("wheel-lock", help="verify one wheel against the stage")
    lock.add_argument("--wheel-dir", required=True, help="directory holding exactly one wheel")
    lock.add_argument("--stage", required=True, help="stage directory produced by stage")
    lock.add_argument("--out", required=True, help="requirements file to write")
    lock.add_argument("--contract-sha256", default="", help="expected packaged contract digest")
    lock.set_defaults(handler=command_wheel_lock)
    return parser


def main(argv: list[str] | None = None) -> int:
    arguments = build_parser().parse_args(argv)
    try:
        return arguments.handler(arguments)
    except HelperError as error:
        log(f"build_dist: {error}")
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
