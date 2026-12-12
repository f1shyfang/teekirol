#!/usr/bin/env python3
"""Staging, artifact-inspection and hash-lock helper for the Python SDK distribution.

Five commands, all stdlib-only so they can run under ``python -I`` in any lane:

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
    symlink, submodule or hand-maintained copy of the YAML can enter it. An
    optional ``--epoch`` must equal that commit's own committer time.

``wheel-lock``
    Require exactly one built SDK wheel, prove that its package directory holds
    exactly the staged package-source files plus the project's declared
    force-include artifacts with identical bytes, prove that the packaged
    contract matches the stage byte for byte, and then write an external
    direct-file requirement carrying the computed wheel SHA-256 for
    ``pip install --require-hashes``. The wheel RECORD is parsed as CSV, must
    hold exactly one row per archive member, and every row must carry the
    URL-safe base64 SHA-256 digest and byte size of that member.

``sdist-lock``
    The same contract for exactly one built sdist: one ``.tar.gz``, a single
    normalized root, no links or directories, the declared sdist layout of the
    staged tree and nothing else, identical source bytes to the stage, and a
    ``PKG-INFO`` that declares the same distribution. It writes an external
    direct-file requirement carrying the sdist SHA-256.

``inspect``
    Describe one wheel or sdist as canonical JSON without trusting the builder:
    member paths, sizes, digests, modes and timestamps, the metadata headers, the
    wheel tag and entry point, the RECORD summary, the packaged resources, the
    contract digest and the license/notice posture. With ``--epoch`` every
    archive timestamp must equal the pinned source time, which is what makes two
    independent stages comparable.

``unpack-sdist``
    Extract one sdist into a fresh external directory, refusing links, directory
    members, absolute or traversing paths and duplicate names, and print the
    single root directory that was created.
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
import tarfile
import time
import tomllib
import zipfile
from pathlib import Path
from typing import Any

REPO_PATH = "packages/conversations-python"
CONTRACT_PATH = "packages/conversations/openapi/v1.yaml"
CONTRACT_STAGE_PATH = "src/teekirol_conversations/openapi/v1.yaml"
CONTRACT_PACKAGE_PATH = "teekirol_conversations/openapi/v1.yaml"
PACKAGE_SOURCE_DIR = "src/teekirol_conversations"
PKG_INFO_PATH = "PKG-INFO"
OBJECT_FORMAT_LENGTH = {"sha1": 40, "sha256": 64}
REGULAR_MODES = {"100644": 0o644, "100755": 0o755}
#: Tar and zip members may only carry a normal file mode, never a set-id or
#: world-writable bit.
ARCHIVE_FILE_MODES = frozenset({0o644, 0o755})
#: The wheel this pure-Python distribution must declare, and its format version.
PURE_WHEEL_TAG = "py3-none-any"
WHEEL_FORMAT_VERSION = "1.0"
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
    # Pin every staged entry to the commit time so two independent stages of the
    # same commit are identical in bytes, mode and timestamp. A caller-supplied
    # epoch is an independent reading of that same source time and must agree.
    epoch = int(git(repo, "show", "-s", "--format=%ct", commit))
    if arguments.epoch is not None and arguments.epoch != epoch:
        raise HelperError(
            f"--epoch {arguments.epoch} is not the committer time {epoch} of {commit}"
        )
    out.mkdir(parents=True)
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


def metadata_headers(text: str) -> dict[str, list[str]]:
    """Read the RFC 822-style header block of a METADATA or PKG-INFO file."""
    headers: dict[str, list[str]] = {}
    for line in text.split("\n"):
        if not line:
            break
        if line[:1] in (" ", "\t"):
            if not headers:
                raise HelperError("a metadata file starts with a continuation line")
            last = next(reversed(headers))
            headers[last][-1] = f"{headers[last][-1]} {line.strip()}"
            continue
        name, separator, value = line.partition(":")
        if not separator or not name or name != name.strip():
            raise HelperError(f"metadata header is malformed: {line!r}")
        headers.setdefault(name, []).append(value.strip())
    return headers


def requirement_shape(text: str) -> tuple[str, tuple[str, ...]]:
    """Reduce one requirement to its distribution name and sorted constraints."""
    body = text.split(";")[0].strip()
    match = re.fullmatch(r"([A-Za-z0-9._-]+)\s*(.*)", body)
    if match is None:
        raise HelperError(f"unparsable requirement: {text!r}")
    constraints = tuple(
        sorted(part.strip() for part in match.group(2).strip("() ").split(",") if part.strip())
    )
    return match.group(1).lower(), constraints


def declared_requirements(table: dict[str, Any]) -> list[tuple[str, tuple[str, ...]]]:
    dependencies = table["project"].get("dependencies") or []
    if not isinstance(dependencies, list):
        raise HelperError("the project dependencies must be a list")
    return sorted(requirement_shape(str(item)) for item in dependencies)


def stage_project(stage: Path) -> dict[str, Any]:
    """Read the staged project declarations every artifact is judged against."""
    document = tomllib.loads((stage / "pyproject.toml").read_text(encoding="utf-8"))
    project = document.get("project")
    if not isinstance(project, dict):
        raise HelperError(f"{stage}/pyproject.toml declares no [project] table")
    if "name" not in project or "version" not in project:
        raise HelperError(f"{stage}/pyproject.toml declares no name and version")
    targets = document.get("tool", {}).get("hatch", {}).get("build", {}).get("targets", {})
    return {
        "project": project,
        "scripts": project.get("scripts") or {},
        "forceInclude": (targets.get("wheel") or {}).get("force-include") or {},
        "sdistInclude": (targets.get("sdist") or {}).get("include") or [],
    }


def staged_resources(stage: Path, force_include: dict[str, str]) -> dict[str, dict[str, Any]]:
    """Every package resource the staged source and its force-include table declare."""
    resources: dict[str, dict[str, Any]] = {}
    for path in sorted((stage / PACKAGE_SOURCE_DIR).rglob("*")):
        if path.is_file():
            relative = path.relative_to(stage / PACKAGE_SOURCE_DIR).as_posix()
            resources[f"teekirol_conversations/{relative}"] = {
                "bytes": path.read_bytes(),
                "source": path.relative_to(stage).as_posix(),
            }
    if CONTRACT_PACKAGE_PATH not in resources:
        raise HelperError(f"stage has no {CONTRACT_STAGE_PATH}")
    # Declared artifact paths outside the package source (README, example) are
    # mapped into the wheel by the project's own force-include table.
    for source, member in sorted(force_include.items()):
        staged = stage / source
        if not staged.is_file():
            raise HelperError(f"force-include source is not staged: {source}")
        if member in resources:
            raise HelperError(f"force-include target {member} is declared twice")
        resources[member] = {"bytes": staged.read_bytes(), "source": source}
    return resources


def entry_point_sections(text: str) -> dict[str, dict[str, str]]:
    """Read a dist-info ``entry_points.txt`` into its sections."""
    sections: dict[str, dict[str, str]] = {}
    current: dict[str, str] | None = None
    for line in text.split("\n"):
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("[") and stripped.endswith("]"):
            current = sections.setdefault(stripped[1:-1], {})
            continue
        if current is None:
            raise HelperError("entry_points.txt has a value outside a section")
        name, separator, value = stripped.partition("=")
        if not separator:
            raise HelperError(f"entry_points.txt row is malformed: {stripped!r}")
        current[name.strip()] = value.strip()
    return sections


def dos_time(epoch: int) -> tuple[int, int, int, int, int, int]:
    """The UTC zip timestamp for one source epoch, at zip's two-second resolution."""
    stamp = time.gmtime(epoch)
    return (
        stamp.tm_year,
        stamp.tm_mon,
        stamp.tm_mday,
        stamp.tm_hour,
        stamp.tm_min,
        stamp.tm_sec - stamp.tm_sec % 2,
    )


def check_metadata(
    header_text: str, table: dict[str, Any], label: str
) -> dict[str, Any]:
    """Judge one metadata header block against the project it claims to describe."""
    project = table["project"]
    name, version = project["name"], project["version"]
    headers = metadata_headers(header_text)
    if headers.get("Name") != [name]:
        raise HelperError(f"{label} does not declare the name {name}")
    if headers.get("Version") != [version]:
        raise HelperError(f"{label} does not declare the version {version}")
    requires_python = project.get("requires-python")
    if requires_python is not None and headers.get("Requires-Python") != [requires_python]:
        raise HelperError(f"{label} does not declare Requires-Python: {requires_python}")
    declared = declared_requirements(table)
    requires_dist = headers.get("Requires-Dist") or []
    for item in requires_dist:
        # The single direct runtime requirement is unconditional: an environment
        # marker would make the archive metadata install a different closure per
        # interpreter, which no reviewed lock covers.
        if ";" in item:
            raise HelperError(
                f"{label} declares a requirement with an environment marker: {item!r}"
            )
    observed = sorted(requirement_shape(item) for item in requires_dist)
    if observed != declared:
        raise HelperError(
            f"{label} declares requirements {observed}, expected {declared}"
        )
    declared_license = project.get("license")
    if declared_license is None and (
        headers.get("License") or headers.get("License-Expression") or headers.get("License-File")
    ):
        raise HelperError(f"{label} claims a license the project does not declare")
    if declared_license is not None and not headers.get("License"):
        raise HelperError(f"{label} omits the declared license {declared_license!r}")
    return {
        "name": name,
        "version": version,
        "requiresPython": requires_python,
        "requiresDist": headers.get("Requires-Dist") or [],
        "license": headers.get("License") or headers.get("License-Expression") or [],
        "licenseFiles": headers.get("License-File") or [],
        "classifiers": headers.get("Classifiers") or headers.get("Classifier") or [],
    }


def resource_facts(
    resources: dict[str, dict[str, Any]], prefix: str
) -> dict[str, dict[str, Any]]:
    """Describe the packaged resources the contract and the distribution require."""
    facts: dict[str, dict[str, Any]] = {}
    for member, entry in sorted(resources.items()):
        facts[member] = {
            "size": len(entry["bytes"]),
            "sha256": sha256_bytes(entry["bytes"]),
            "source": entry["source"],
            "archivePath": f"{prefix}{member}",
        }
    return facts


def check_required_resources(resources: dict[str, dict[str, Any]], label: str) -> None:
    """The marker, README, example and contract are the required package data."""
    for member in (
        "teekirol_conversations/py.typed",
        "teekirol_conversations/README.md",
        "teekirol_conversations/examples/support_conversation.py",
        CONTRACT_PACKAGE_PATH,
    ):
        if member not in resources:
            raise HelperError(f"{label} carries no {member}")
    if resources["teekirol_conversations/py.typed"]["bytes"] != b"":
        raise HelperError(f"{label} marker is not empty")
    readme = resources["teekirol_conversations/README.md"]["bytes"].decode("utf-8")
    if not readme.startswith("# teekirol-conversations"):
        raise HelperError(f"{label} README does not open with its title")
    example = resources["teekirol_conversations/examples/support_conversation.py"]["bytes"]
    compile(example, "support_conversation.py", "exec")


def wheel_facts(
    wheel: Path, stage: Path, contract_sha256: str, epoch: int | None
) -> dict[str, Any]:
    """Describe and judge one built wheel against the stage and the source time."""
    table = stage_project(stage)
    project = table["project"]
    name, version = project["name"], project["version"]
    dist_info = f"{name.replace('-', '_')}-{version}.dist-info"
    resources = staged_resources(stage, table["forceInclude"])
    check_required_resources(resources, "stage")
    facts: dict[str, Any] = {
        "kind": "wheel",
        "artifact": wheel.name,
        "size": wheel.stat().st_size,
        "sha256": sha256_file(wheel),
        "epoch": epoch,
        "distInfo": dist_info,
    }
    with zipfile.ZipFile(wheel) as archive:
        infos = [item for item in archive.infolist() if not item.is_dir()]
        names = [item.filename for item in infos]
        counted: dict[str, int] = {}
        for member in names:
            counted[member] = counted.get(member, 0) + 1
        duplicates = sorted(member for member, count in counted.items() if count > 1)
        if duplicates:
            raise HelperError(f"wheel repeats archive member names: {duplicates}")
        members = {item.filename: item for item in infos}
        metadata_name = f"{dist_info}/METADATA"
        if metadata_name not in members:
            raise HelperError(f"wheel has no {metadata_name}")
        metadata_text = archive.read(metadata_name).decode("utf-8")
        if f"Name: {name}\n" not in metadata_text or f"Version: {version}\n" not in metadata_text:
            raise HelperError(f"wheel metadata does not declare {name} {version}")
        facts["metadata"] = check_metadata(metadata_text, table, "wheel metadata")

        packaged = {m for m in members if m.startswith("teekirol_conversations/")}
        missing = sorted(set(resources) - packaged)
        surplus = sorted(packaged - set(resources))
        if missing or surplus:
            raise HelperError(
                f"wheel package resources differ from stage: missing={missing} surplus={surplus}"
            )
        for member, entry in resources.items():
            if archive.read(member) != entry["bytes"]:
                raise HelperError(f"wheel member {member} differs from staged {entry['source']}")

        contract_bytes = resources[CONTRACT_PACKAGE_PATH]["bytes"]
        packaged_contract_sha256 = sha256_bytes(contract_bytes)
        if contract_sha256 and packaged_contract_sha256 != contract_sha256:
            raise HelperError(
                f"packaged contract sha256 is {packaged_contract_sha256}, "
                f"expected {contract_sha256}"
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

        wheel_name = f"{dist_info}/WHEEL"
        if wheel_name not in members:
            raise HelperError(f"wheel has no {wheel_name}")
        wheel_headers = metadata_headers(archive.read(wheel_name).decode("utf-8"))
        if wheel_headers.get("Wheel-Version") != [WHEEL_FORMAT_VERSION]:
            raise HelperError(f"wheel declares an unexpected Wheel-Version: {wheel_headers}")
        if wheel_headers.get("Root-Is-Purelib") != ["true"]:
            raise HelperError("wheel is not a pure-Python root-is-purelib distribution")
        if wheel_headers.get("Tag") != [PURE_WHEEL_TAG]:
            raise HelperError(
                f"wheel is tagged {wheel_headers.get('Tag')}, expected [{PURE_WHEEL_TAG}]"
            )
        entry_name = f"{dist_info}/entry_points.txt"
        if entry_name not in members:
            raise HelperError(f"wheel has no {entry_name}")
        sections = entry_point_sections(archive.read(entry_name).decode("utf-8"))
        expected_scripts = {str(key): str(value) for key, value in table["scripts"].items()}
        if not expected_scripts:
            raise HelperError("the project declares no console script")
        if sections.get("console_scripts") != expected_scripts:
            raise HelperError(
                f"wheel console scripts are {sections.get('console_scripts')}, "
                f"expected {expected_scripts}"
            )

        expected_time = None if epoch is None else dos_time(epoch)
        checkouts = (str(repo_root(None)).encode("utf-8"), str(stage).encode("utf-8"))
        described: list[dict[str, Any]] = []
        for member in sorted(names):
            info = members[member]
            mode = (info.external_attr >> 16) & 0o7777
            if mode not in ARCHIVE_FILE_MODES:
                raise HelperError(f"wheel member {member} has mode {oct(mode)}")
            if expected_time is not None and tuple(info.date_time) != expected_time:
                raise HelperError(
                    f"wheel member {member} is timestamped {info.date_time}, "
                    f"expected {expected_time}"
                )
            payload = archive.read(member)
            if any(prefix in payload for prefix in checkouts):
                raise HelperError(f"wheel member {member} embeds a local path")
            described.append(
                {
                    "path": member,
                    "size": len(payload),
                    "sha256": sha256_bytes(payload),
                    "mode": mode,
                    "timestamp": list(info.date_time),
                    "compressType": info.compress_type,
                }
            )
        facts["wheelTag"] = PURE_WHEEL_TAG
        facts["wheelVersion"] = WHEEL_FORMAT_VERSION
        facts["entryPoints"] = sections
        facts["record"] = {
            "rows": len(rows),
            "algorithm": "sha256",
            "selfListed": record_name in rows,
            "selfDigest": rows[record_name]["value"],
        }
        facts["contract"] = {
            "path": CONTRACT_PACKAGE_PATH,
            "size": len(contract_bytes),
            "sha256": packaged_contract_sha256,
        }
        facts["resources"] = resource_facts(resources, "")
        facts["members"] = described
        facts["notices"] = sorted(
            member
            for member in names
            if re.search(r"(?i)(^|/)(licen[cs]e|notice|copying)([.\-]|$)", member)
        )
    return facts


def expected_sdist_members(stage: Path, root: str, table: dict[str, Any]) -> dict[str, str]:
    """Map every expected sdist member to the staged file it must reproduce."""
    expected: dict[str, str] = {}
    for pattern in table["sdistInclude"]:
        if not isinstance(pattern, str) or not pattern.startswith("/"):
            raise HelperError(f"unsupported sdist include entry: {pattern!r}")
        relative = pattern.lstrip("/")
        target = stage / relative
        if target.is_file():
            expected[f"{root}/{relative}"] = relative
        elif target.is_dir():
            for path in sorted(target.rglob("*")):
                if path.is_file():
                    member = path.relative_to(stage).as_posix()
                    expected[f"{root}/{member}"] = member
        else:
            raise HelperError(f"sdist include entry is not staged: {pattern}")
    if not expected:
        raise HelperError("the project declares no sdist contents")
    return expected


def sdist_facts(
    sdist: Path, stage: Path, contract_sha256: str, epoch: int | None
) -> dict[str, Any]:
    """Describe and judge one built sdist against the stage and the source time."""
    table = stage_project(stage)
    project = table["project"]
    name, version = project["name"], project["version"]
    root = f"{name.replace('-', '_')}-{version}"
    payload = sdist.read_bytes()
    if not payload.startswith(b"\x1f\x8b\x08"):
        raise HelperError(f"{sdist.name} is not a gzip-compressed tar archive")
    flags = payload[3]
    if flags & 0x08:
        raise HelperError(f"{sdist.name} gzip header embeds a file name")
    gzip_mtime = int.from_bytes(payload[4:8], "little")
    if epoch is not None and gzip_mtime != epoch:
        raise HelperError(f"sdist gzip mtime is {gzip_mtime}, expected {epoch}")
    expected = expected_sdist_members(stage, root, table)
    # PKG-INFO is generated by the backend from the declared metadata, not staged.
    package_info = f"{root}/{PKG_INFO_PATH}"
    expected[package_info] = PKG_INFO_PATH
    facts: dict[str, Any] = {
        "kind": "sdist",
        "artifact": sdist.name,
        "size": len(payload),
        "sha256": sha256_bytes(payload),
        "epoch": epoch,
        "root": root,
        "gzipMtime": gzip_mtime,
    }
    if CONTRACT_STAGE_PATH not in {member for member in expected.values()}:
        raise HelperError(f"the sdist layout carries no {CONTRACT_STAGE_PATH}")
    described: list[dict[str, Any]] = []
    contents: dict[str, bytes] = {}
    with tarfile.open(fileobj=io.BytesIO(payload), mode="r:gz") as archive:
        members = archive.getmembers()
        seen: set[str] = set()
        for member in members:
            if member.name in seen:
                raise HelperError(f"sdist repeats the member {member.name}")
            seen.add(member.name)
            if not member.isfile():
                raise HelperError(f"sdist member {member.name} is not a regular file")
            if member.name not in expected:
                raise HelperError(f"sdist carries an unpackaged member {member.name}")
            if member.mode not in ARCHIVE_FILE_MODES:
                raise HelperError(f"sdist member {member.name} has mode {oct(member.mode)}")
            if member.uid != 0 or member.gid != 0 or member.uname or member.gname:
                raise HelperError(f"sdist member {member.name} carries an owner")
            if epoch is not None and member.mtime != epoch:
                raise HelperError(
                    f"sdist member {member.name} has mtime {member.mtime}, expected {epoch}"
                )
            handle = archive.extractfile(member)
            if handle is None:
                raise HelperError(f"sdist member {member.name} has no payload")
            content = handle.read()
            if len(content) != member.size:
                raise HelperError(f"sdist member {member.name} is truncated")
            contents[member.name] = content
            described.append(
                {
                    "path": member.name,
                    "size": member.size,
                    "sha256": sha256_bytes(content),
                    "mode": member.mode,
                    "mtime": member.mtime,
                }
            )
    missing = sorted(set(expected) - set(contents))
    if missing:
        raise HelperError(f"sdist is missing {missing}")
    if package_info not in contents:
        raise HelperError(f"sdist has no {PKG_INFO_PATH}")
    for member, relative in expected.items():
        if member == package_info:
            continue
        staged = (stage / relative).read_bytes()
        if contents[member] != staged:
            raise HelperError(f"sdist member {member} differs from staged {relative}")
    checkout = str(repo_root(None)).encode("utf-8")
    for member, content in contents.items():
        if checkout in content:
            raise HelperError(f"sdist member {member} embeds a checkout path")
    contract_bytes = contents[f"{root}/{CONTRACT_STAGE_PATH}"]
    packaged_contract_sha256 = sha256_bytes(contract_bytes)
    if contract_sha256 and packaged_contract_sha256 != contract_sha256:
        raise HelperError(
            f"packaged contract sha256 is {packaged_contract_sha256}, "
            f"expected {contract_sha256}"
        )
    facts["metadata"] = check_metadata(
        contents[package_info].decode("utf-8"), table, "sdist PKG-INFO"
    )
    facts["contract"] = {
        "path": CONTRACT_STAGE_PATH,
        "size": len(contract_bytes),
        "sha256": packaged_contract_sha256,
    }
    resources = {
        member.removeprefix(f"{root}/"): {
            "bytes": content,
            "source": member.removeprefix(f"{root}/"),
        }
        for member, content in contents.items()
        if member != package_info
    }
    facts["resources"] = resource_facts(resources, f"{root}/")
    for member in (
        CONTRACT_STAGE_PATH,
        f"{PACKAGE_SOURCE_DIR}/py.typed",
        "README.md",
        "examples/support_conversation.py",
        "pyproject.toml",
    ):
        if member not in resources:
            raise HelperError(f"sdist carries no {member}")
    facts["members"] = described
    facts["notices"] = sorted(
        member
        for member in contents
        if re.search(r"(?i)(^|/)(licen[cs]e|notice|copying)([.\-]|$)", member)
    )
    return facts


def command_wheel_lock(arguments: argparse.Namespace) -> int:
    wheel_dir = Path(arguments.wheel_dir).resolve()
    stage = Path(arguments.stage).resolve()
    wheels = sorted(wheel_dir.glob("*.whl"))
    if len(wheels) != 1:
        raise HelperError(f"expected exactly one wheel in {wheel_dir}, found {len(wheels)}")
    wheel = wheels[0]
    facts = wheel_facts(wheel, stage, arguments.contract_sha256, arguments.epoch)
    name = facts["metadata"]["name"]
    contract_sha256 = facts["contract"]["sha256"]
    wheel_sha256 = facts["sha256"]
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


def command_sdist_lock(arguments: argparse.Namespace) -> int:
    sdist_dir = Path(arguments.sdist_dir).resolve()
    stage = Path(arguments.stage).resolve()
    sdists = sorted(sdist_dir.glob("*.tar.gz"))
    if len(sdists) != 1:
        raise HelperError(f"expected exactly one sdist in {sdist_dir}, found {len(sdists)}")
    sdist = sdists[0]
    facts = sdist_facts(sdist, stage, arguments.contract_sha256, arguments.epoch)
    name = facts["metadata"]["name"]
    contract_sha256 = facts["contract"]["sha256"]
    requirement = (
        "# Generated by packages/conversations-python/tools/build_dist.py sdist-lock.\n"
        "# Direct local sdist requirement for the built Conversations Python SDK preview.\n"
        "# Install offline with --no-build-isolation and the locked builder preinstalled.\n"
        f"# sdist: {sdist.name}\n"
        f"# size: {facts['size']}\n"
        f"# contract-sha256: {contract_sha256}\n"
        f"# contract-path: {CONTRACT_STAGE_PATH}\n"
        f"{name} @ {sdist.as_uri()} \\\n"
        f"    --hash=sha256:{facts['sha256']}\n"
    )
    out = Path(arguments.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(requirement, encoding="utf-8")
    log(
        f"locked {sdist.name} sha256 {facts['sha256']} contract {contract_sha256} into {out}"
    )
    print(requirement, end="")
    return 0


def command_inspect(arguments: argparse.Namespace) -> int:
    stage = Path(arguments.stage).resolve()
    artifact = Path(arguments.artifact).resolve()
    if arguments.kind == "wheel":
        facts = wheel_facts(artifact, stage, arguments.contract_sha256, arguments.epoch)
    else:
        facts = sdist_facts(artifact, stage, arguments.contract_sha256, arguments.epoch)
    rendered = json.dumps(facts, indent=2, sort_keys=True) + "\n"
    if arguments.out:
        out = Path(arguments.out).resolve()
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(rendered, encoding="utf-8")
    print(rendered, end="")
    return 0


def command_unpack_sdist(arguments: argparse.Namespace) -> int:
    sdist = Path(arguments.sdist).resolve()
    out = Path(arguments.out).resolve()
    if out.exists():
        raise HelperError(f"unpack directory is not fresh: {out}")
    payload = sdist.read_bytes()
    if not payload.startswith(b"\x1f\x8b\x08"):
        raise HelperError(f"{sdist.name} is not a gzip-compressed tar archive")
    roots: set[str] = set()
    names: set[str] = set()
    with tarfile.open(fileobj=io.BytesIO(payload), mode="r:gz") as archive:
        members = archive.getmembers()
        if not members:
            raise HelperError(f"{sdist.name} is empty")
        for member in members:
            if not member.isfile():
                raise HelperError(f"sdist member {member.name} is not a regular file")
            parts = Path(member.name).parts
            if Path(member.name).is_absolute() or ".." in parts or not parts:
                raise HelperError(f"sdist member {member.name} is not a safe path")
            if member.name in names:
                raise HelperError(f"sdist repeats the member {member.name}")
            names.add(member.name)
            roots.add(parts[0])
        if len(roots) != 1:
            raise HelperError(f"sdist holds {sorted(roots)} roots, expected exactly one")
        out.mkdir(parents=True)
        for member in members:
            target = out / member.name
            target.parent.mkdir(parents=True, exist_ok=True)
            handle = archive.extractfile(member)
            if handle is None:
                raise HelperError(f"sdist member {member.name} has no payload")
            content = handle.read()
            if len(content) != member.size:
                raise HelperError(f"sdist member {member.name} is truncated")
            target.write_bytes(content)
            target.chmod(member.mode)
            os.utime(target, (member.mtime, member.mtime))
    root = out / next(iter(roots))
    log(f"unpacked {sdist.name} into {root}")
    print(root)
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
    stage.add_argument(
        "--epoch",
        type=int,
        default=None,
        help="optional independent reading of the commit's own source time",
    )
    stage.set_defaults(handler=command_stage)

    lock = subparsers.add_parser("wheel-lock", help="verify one wheel against the stage")
    lock.add_argument("--wheel-dir", required=True, help="directory holding exactly one wheel")
    lock.add_argument("--stage", required=True, help="stage directory produced by stage")
    lock.add_argument("--out", required=True, help="requirements file to write")
    lock.add_argument("--contract-sha256", default="", help="expected packaged contract digest")
    lock.add_argument("--epoch", type=int, default=None, help="pinned source time to enforce")
    lock.set_defaults(handler=command_wheel_lock)

    sdist = subparsers.add_parser("sdist-lock", help="verify one sdist against the stage")
    sdist.add_argument("--sdist-dir", required=True, help="directory holding exactly one sdist")
    sdist.add_argument("--stage", required=True, help="stage directory produced by stage")
    sdist.add_argument("--out", required=True, help="requirements file to write")
    sdist.add_argument("--contract-sha256", default="", help="expected packaged contract digest")
    sdist.add_argument("--epoch", type=int, default=None, help="pinned source time to enforce")
    sdist.set_defaults(handler=command_sdist_lock)

    inspect = subparsers.add_parser("inspect", help="describe one artifact as canonical JSON")
    inspect.add_argument("--kind", required=True, choices=("wheel", "sdist"))
    inspect.add_argument("--artifact", required=True, help="one built wheel or sdist")
    inspect.add_argument("--stage", required=True, help="stage directory produced by stage")
    inspect.add_argument("--out", default="", help="optional path for the JSON record")
    inspect.add_argument("--contract-sha256", default="", help="expected packaged contract digest")
    inspect.add_argument(
        "--epoch", type=int, default=None, help="pinned source time every member must carry"
    )
    inspect.set_defaults(handler=command_inspect)

    unpack = subparsers.add_parser("unpack-sdist", help="extract one sdist into a fresh directory")
    unpack.add_argument("--sdist", required=True, help="one built sdist")
    unpack.add_argument("--out", required=True, help="fresh, non-existent directory")
    unpack.set_defaults(handler=command_unpack_sdist)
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
