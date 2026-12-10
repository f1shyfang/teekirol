"""The trusted bootstrap: verify the installed release, then run the supervisor.

This file is the only component whose bytes the launcher checks before anything else runs,
so it deliberately imports nothing from the harness until every other component, the
approval record, the whole pinned runtime and the protection of the installation have been
verified. If any check fails, no candidate code runs at all.

The administrator boundary is not one of the approval's options. Every ordinary installed
replay and every `--verify-only` needs a release the running operator cannot change - owner,
ancestors, entries, effective write access and the approved external runtime paths - and is
refused before any case is staged. There is one implementation of that decision, and this
file does not keep a second copy of it: the generated shell entry decides the release closure
before it sources a release helper or starts the installed interpreter, and `envverify`
decides the whole closure once, after this file has verified the byte manifest, before an
approved binary is executed. An approval that omits, softens or disables the protection
record changes nothing on either path. Provisioning therefore produces a protected stage that
must be transferred to an administrator and then verified as a non-owner; a release the
operator can still write never verifies itself.

It exposes the specification's operator options and nothing else: the repository, the
candidate commit, the suite, its reviewed digest, `--jobs` and the work directory. The private
pins and the gate's test seam are a closed vocabulary that only an approval record approved
for the seam may use, so an ordinary installation refuses those switches rather than trusting
the caller. The seam is a separate feasibility entry with a closed mode name, installed as
its own release and never by default; an ordinary invocation cannot reach it, and the only
thing it may skip is ordinary admission, never the byte closure.

Nothing here reads the candidate checkout, a working tree or a network: the repository path
is only ever handed to trusted Git plumbing inside the supervisor.
"""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import stat
import sys
import tempfile
from pathlib import Path
from typing import Any, NoReturn

MANIFEST_NAME = "MANIFEST.sha256"
APPROVAL_NAME = "approval.json"
EXIT_DELIVERY_FAILED = 2
#: The app-owned, owner-only parent that default staging trees are created under, the prefix
#: of one run's own private tree, and the advisory marker that says the tree is still live.
STAGING_PARENT_NAME = "teekirol-sim-staging"
RUN_PREFIX = "run-"
RUN_LOCK_NAME = ".lock"
GATE_MODES = (
    "batch",
    "drop_receipt",
    "interpret",
    "interrupt",
    "memory",
    "output",
    "probe_after",
    "probe_before",
    "profile",
    "protocol",
    "slow",
)
#: Every reason this entry may publish, and nothing else. An unknown condition becomes
#: `harness_error`, so a component's own text never reaches a consumer.
REASONS = frozenset(
    {
        "suite_unavailable",
        "suite_sha256_mismatch",
        "suite_too_large",
        "suite_not_regular",
        "suite_invalid_utf8",
        "suite_invalid_json",
        "suite_duplicate_key",
        "suite_too_deep",
        "suite_invalid_envelope",
        "suite_unknown_scenario",
        "suite_unknown_expectation",
        "suite_unknown_profile",
        "suite_unpaired_surrogate",
        "suite_blank_message",
        "suite_message_too_long",
        "suite_case_count",
        "suite_turn_count",
        "catalog_unavailable",
        "catalog_mismatch",
        "profile_inconsistent",
        "unsupported_option",
        "unsupported_resource_setting",
        "approval_mismatch",
        "asset_missing",
        "manifest_mismatch",
        "bootstrap_mismatch",
        "verification_helper_mismatch",
        "interpreter_manifest_mismatch",
        "environment_manifest_mismatch",
        "library_manifest_mismatch",
        "interpreter_unverified",
        "environment_unverified",
        "libraries_unverified",
        "interpreter_tree_mismatch",
        "environment_tree_mismatch",
        "library_mismatch",
        "loader_mismatch",
        "binary_mismatch",
        "distribution_mismatch",
        "version_mismatch",
        "protection_required",
        "resources_pinned",
        "test_seam_unapproved",
        "gate_mode_unknown",
        "candidate_invalid",
        "candidate_unknown",
        "candidate_unavailable",
        "candidate_incomplete",
        "private_option_refused",
        "sha256sum_missing",
        "runtime_missing",
        "release_outside_source",
        "release_not_empty",
        "harness_error",
        "harness_verificationerror",
        "harness_protocolerror",
        "harness_supervisorerror",
        "harness_internalerror",
    }
)
#: A refusal names its own reason; anything unrecognised is a bounded generic code.
VERIFICATION_REASONS = {
    "the bootstrap does not match the installed digest": "bootstrap_mismatch",
    "the manifest does not match the installed digest": "manifest_mismatch",
    "the approval record does not match the installed digest": "approval_mismatch",
    "the approval record is not an approval document": "approval_mismatch",
    "the manifest is empty": "manifest_mismatch",
    "a manifest entry is missing from the release": "manifest_mismatch",
    "a release file does not match the manifest": "manifest_mismatch",
    "the load path contains code the manifest does not cover": "manifest_mismatch",
    "the approval pins no catalog digest": "approval_mismatch",
    "the approval pins no contract asset digest": "approval_mismatch",
    "the approved catalog does not match its pinned digest": "catalog_mismatch",
    "the approved contract runtime does not match its pinned digest": "manifest_mismatch",
    "the approval pins no inbound fixture": "approval_mismatch",
    "the approved inbound fixture does not match its pinned digest": "approval_mismatch",
    "a pinned prlimit does not match the approval": "binary_mismatch",
    "the pinned prlimit reports an unexpected version": "version_mismatch",
    "the pinned prlimit is missing": "binary_mismatch",
    "a pinned binary is missing": "binary_mismatch",
    "an approval copy may not replace the installed approval": "approval_mismatch",
    "the release is not protected from the running operator": "protection_required",
    "the pinned interpreter tree is missing": "interpreter_tree_mismatch",
    "the pinned interpreter tree carries a symlink": "interpreter_tree_mismatch",
    "the pinned interpreter tree does not match the approval": "interpreter_tree_mismatch",
    "the pinned interpreter tree has an unexpected file count": "interpreter_tree_mismatch",
    "the pinned interpreter binary is missing": "interpreter_tree_mismatch",
    "the pinned interpreter binary does not match the approval": "interpreter_tree_mismatch",
    "the pinned site-packages tree is missing": "environment_tree_mismatch",
    "the pinned site-packages tree carries a symlink": "environment_tree_mismatch",
    "the pinned site-packages tree does not match the approval": "environment_tree_mismatch",
    "the pinned site-packages tree has an unexpected file count": "environment_tree_mismatch",
    "the pinned environment has no site-packages": "environment_tree_mismatch",
    "an installed distribution has no readable METADATA file": "distribution_mismatch",
    "an installed distribution has an oversized METADATA file": "distribution_mismatch",
    "an installed distribution does not name its version": "distribution_mismatch",
    "the installed distributions are not the hash-locked set": "distribution_mismatch",
    "a pinned binary is missing": "binary_mismatch",
    "a pinned binary does not match the approval": "binary_mismatch",
    "a pinned system library is missing": "library_mismatch",
    "a pinned system library does not match the approval": "library_mismatch",
    "the pinned loader is missing": "loader_mismatch",
    "the pinned loader does not match the approval": "loader_mismatch",
    "the pinned interpreter reports an unexpected version": "version_mismatch",
    "the pinned Node reports an unexpected version": "version_mismatch",
    "the pinned bubblewrap reports an unexpected version": "version_mismatch",
    "the pinned Git reports an unexpected version": "version_mismatch",
    "the release path must be absolute": "harness_error",
    "this release is not approved for the requested test seam": "test_seam_unapproved",
    "this feasibility release refuses ordinary admission": "test_seam_unapproved",
    "a run needs a repository and a candidate": "unsupported_option",
    "the approval pins bounds this release does not accept": "resources_pinned",
    "the catalog changed after verification": "catalog_mismatch",
    "the candidate must be an exact 40-hex commit id": "candidate_invalid",
    "the candidate did not resolve to the exact commit named": "candidate_unknown",
    "the candidate is not a commit object": "candidate_unknown",
}


class VerificationError(RuntimeError):
    """The installed release, its approval record or its runtime is not trustworthy."""


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _load_json(path: Path, limit: int) -> Any:
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode):
            raise VerificationError(f"{path.name} is not a regular file")
        data = b""
        while len(data) <= limit:
            chunk = os.read(descriptor, 1 << 16)
            if not chunk:
                break
            data += chunk
        if len(data) > limit:
            raise VerificationError(f"{path.name} is larger than {limit} bytes")
    finally:
        os.close(descriptor)
    return json.loads(data.decode("utf-8"))


def verify_release(
    *,
    release: Path,
    manifest_sha256: str,
    approval_sha256: str,
    bootstrap_sha256: str,
) -> tuple[dict[str, Any], dict[str, str], Path]:
    if _sha256_file(release / "lib" / "bootstrap.py") != bootstrap_sha256:
        raise VerificationError("the bootstrap does not match the installed digest")
    manifest_path = release / MANIFEST_NAME
    if _sha256_file(manifest_path) != manifest_sha256:
        raise VerificationError("the manifest does not match the installed digest")
    approval_path = release / APPROVAL_NAME
    if _sha256_file(approval_path) != approval_sha256:
        raise VerificationError("the approval record does not match the installed digest")

    approval = _load_json(approval_path, 1 << 20)
    if approval.get("schemaVersion") != 1 or approval.get("kind") != "approval":
        raise VerificationError("the approval record is not an approval document")

    manifest = _load_json(manifest_path, 8 << 20)
    if not isinstance(manifest, dict) or not manifest:
        raise VerificationError("the manifest is empty")
    for relative, expected in manifest.items():
        target = release / relative
        if not target.is_file():
            raise VerificationError("a manifest entry is missing from the release")
        if _sha256_file(target) != expected:
            raise VerificationError("a release file does not match the manifest")

    present = {
        path.relative_to(release).as_posix()
        for path in (release / "lib").rglob("*")
        if path.is_file()
    }
    if present != {relative for relative in manifest if relative.startswith("lib/")}:
        raise VerificationError("the load path contains code the manifest does not cover")

    if not str(approval.get("catalog", {}).get("digest", "")):
        raise VerificationError("the approval pins no catalog digest")
    if not str(approval.get("contractAssets", {}).get("digest", "")):
        raise VerificationError("the approval pins no contract asset digest")
    catalog_path = release / str(approval["catalog"]["path"])
    if _sha256_file(catalog_path) != approval["catalog"]["digest"]:
        raise VerificationError("the approved catalog does not match its pinned digest")
    contracts_py = release / "share" / "contracts" / "tools" / "contracts.py"
    if _sha256_file(contracts_py) != approval["contractAssets"].get("contractsPySha256"):
        raise VerificationError("the approved contract runtime does not match its pinned digest")
    inbound_pin = approval.get("inboundFixture") or {}
    if not str(inbound_pin.get("digest", "")):
        raise VerificationError("the approval pins no inbound fixture")
    if _sha256_file(release / str(inbound_pin.get("path", ""))) != inbound_pin["digest"]:
        raise VerificationError("the approved inbound fixture does not match its pinned digest")
    return approval, manifest, catalog_path


#: Conditions whose own text names a path or an object, mapped by prefix to a safe code.
REASON_PREFIXES = (
    ("trusted git", "candidate_unavailable"),
    ("an allowlisted entry is missing", "candidate_incomplete"),
    ("an allowlisted path", "candidate_incomplete"),
    ("the allowlist is empty", "candidate_incomplete"),
    ("the staged candidate bytes", "candidate_incomplete"),
    ("the candidate tree holds", "candidate_incomplete"),
    ("the batch stdin", "candidate_incomplete"),
    ("trusted git returned", "candidate_unavailable"),
)


def _reason_for(error: Exception) -> str:
    text = str(error).strip()
    if text in VERIFICATION_REASONS:
        return VERIFICATION_REASONS[text]
    lowered = text.lower()
    for prefix, reason in REASON_PREFIXES:
        if lowered.startswith(prefix):
            return reason
    candidate = "".join(
        character for character in text.lower().replace(" ", "_") if character.isalnum() or character == "_"
    )[:64]
    return candidate if candidate in REASONS else "harness_error"


class _StrictParser(argparse.ArgumentParser):
    """A parser that never writes a usage line, a switch or an argument value anywhere.

    `argparse` handles a bad switch by formatting the offending text and exiting, and that
    message can quote whatever the operator typed - a mistyped switch followed by a local
    path would put that path on stderr before any redaction layer exists. Every parser
    failure is therefore the approved reason and nothing else, and the usage/help writers
    are inert so no path can reach a stream through them either.
    """

    def error(self, message: str) -> NoReturn:  # noqa: ARG002 - the text is deliberately dropped
        raise VerificationError("unsupported_option")

    def exit(self, status: int = 0, message: str | None = None) -> NoReturn:  # noqa: ARG002
        raise VerificationError("unsupported_option")

    def print_usage(self, file: Any = None) -> None:  # noqa: ARG002 - never writes
        return None

    def print_help(self, file: Any = None) -> None:  # noqa: ARG002 - never writes
        return None


def run(argv: list[str]) -> int:
    parser = _StrictParser(add_help=False, allow_abbrev=False)
    parser.add_argument("--release", required=True)
    parser.add_argument("--manifest-sha256", required=True)
    parser.add_argument("--approval-sha256", required=True)
    parser.add_argument("--bootstrap-sha256", required=True)
    parser.add_argument("--repo", default="")
    parser.add_argument("--candidate", default="")
    parser.add_argument("--suite", default="")
    parser.add_argument("--suite-sha256", default="")
    parser.add_argument("--jobs", default="1")
    parser.add_argument("--work-dir", default="")
    parser.add_argument("--approval", default="")
    parser.add_argument("--verify-only", action="store_true")
    parser.add_argument("--keep-work", action="store_true")
    parser.add_argument("--gate-mode", default="", choices=("", *GATE_MODES))
    try:
        arguments = parser.parse_args(argv)
    except SystemExit:  # pragma: no cover - the strict parser raises instead of exiting
        raise VerificationError("unsupported_option") from None
    release = Path(arguments.release)
    if not release.is_absolute():
        raise VerificationError("the release path must be absolute")
    approval, _manifest, catalog_path = verify_release(
        release=release,
        manifest_sha256=arguments.manifest_sha256,
        approval_sha256=arguments.approval_sha256,
        bootstrap_sha256=arguments.bootstrap_sha256,
    )
    if arguments.approval and Path(arguments.approval).resolve() != (release / APPROVAL_NAME).resolve():
        raise VerificationError("an approval copy may not replace the installed approval")

    # The test seam is a closed vocabulary only a feasibility release's own entry may use:
    # an ordinary entry refuses `--gate-mode` in the shell, and the approval has to name the
    # exact mode even when it arrives. Nothing else about the seam is special - the byte
    # closure is still verified, and the boundary is decided by the same implementation every
    # ordinary invocation uses. An ordinary release keeps `--gate-mode` empty, which is what
    # selects ordinary admission.
    seam = str(arguments.gate_mode)
    seam_record = approval.get("testSeam") if isinstance(approval.get("testSeam"), dict) else {}
    if seam:
        approved_modes = [str(mode) for mode in seam_record.get("modes", [])]
        if seam not in approved_modes:
            raise VerificationError("this release is not approved for the requested test seam")
    elif str(seam_record.get("admission", "")) == "feasibility_only":
        # A feasibility release still installs `bin/simulate`, so the refusal is explicit here
        # rather than left to the shell: the approval names one entry and one admission, and an
        # ordinary invocation - `--verify-only` included - is not it. Only an ordinary release,
        # whose approval carries no such marker, reaches ordinary admission.
        raise VerificationError("this feasibility release refuses ordinary admission")

    sys.path.insert(0, str(release / "lib"))
    _remember(approval, None)
    from simlib import envverify  # noqa: PLC0415 - only after the manifest is verified

    # One shared boundary implementation, read here only after the byte manifest above has
    # matched: it runs before any approved binary and before any case is staged.
    runtime_facts = envverify.verify_runtime(release, approval, require_protection=not seam)
    _remember(approval, runtime_facts)
    if arguments.verify_only:
        if not _emit(
            {
                "schemaVersion": 1,
                "kind": "verify",
                "status": "ok",
                "releaseId": str(approval.get("releaseId", "")),
                "harnessRelease": dict(approval.get("harnessRelease", {})),
                "builder": dict(approval.get("builder", {})),
                "catalogSha256": str(approval.get("catalog", {}).get("digest", "")),
                "contractAssetsSha256": str(approval.get("contractAssets", {}).get("digest", "")),
                "runtime": runtime_facts.as_report(),
            }
        ):
            return _delivery_failure()
        return 0

    if not arguments.repo or not arguments.candidate:
        raise VerificationError("a run needs a repository and a candidate")
    try:
        jobs = int(str(arguments.jobs), 10)
    except ValueError:
        raise VerificationError("unsupported_resource_setting") from None
    if jobs < 1 or jobs > 4:
        raise VerificationError("unsupported_resource_setting")
    seam_approved = bool(seam)
    if arguments.keep_work and not seam_approved:
        # Retaining a staging tree is a test-workspace knob, not an operator option.
        raise VerificationError("private_option_refused")
    if not arguments.suite and not seam_approved:
        # The documented invocation always names the reviewed suite and its digest. Only an
        # approved gate seam may fall back to the catalog's own fixtures, and never silently.
        raise VerificationError("suite_unavailable")
    if arguments.suite and not arguments.suite_sha256:
        raise VerificationError("suite_sha256_mismatch")

    from simlib import catalog as catalog_module  # noqa: PLC0415
    from simlib import checker as checker_module  # noqa: PLC0415
    from simlib import fsx, suites, supervisor  # noqa: PLC0415

    approved = checker_module.ApprovedContracts(str(release / "share" / "contracts"))
    catalog_view = approved.schema_view(str(release / "share" / "catalog"))
    try:
        catalog = catalog_module.load_catalog(
            str(catalog_path),
            registry=catalog_view,
            contracts=approved,
            inbound_path=str(release / "share" / "contracts" / "fixtures" / "v1" / "valid" / "inbound-message.web-chat.json"),
        )
    except fsx.HarnessError:
        raise VerificationError("catalog_unavailable") from None
    if catalog.digest != approval["catalog"]["digest"]:
        raise VerificationError("the catalog changed after verification")

    suite = None
    if arguments.suite:
        suite = suites.load_suite(
            arguments.suite,
            expected_sha256=arguments.suite_sha256,
            catalog=catalog,
            view=catalog_view,
            contracts=approved,
        )

    bounds = supervisor.resources.Bounds().with_jobs(jobs)
    if bounds.disagreements(approval.get("resources", {})):
        raise VerificationError("the approval pins bounds this release does not accept")

    work_root, owned = _staging_root(arguments.work_dir)
    try:
        engine = supervisor.Supervisor(
            release_root=release,
            approval=approval,
            approval_digest=arguments.approval_sha256,
            manifest_digest=arguments.manifest_sha256,
            runtime_facts=runtime_facts,
            catalog=catalog,
            checker=checker_module.Checker(catalog, approved),
            repository=arguments.repo,
            candidate=arguments.candidate,
            work_root=work_root,
            gate=supervisor.Gate(mode=arguments.gate_mode or None),
            keep_work=arguments.keep_work,
            jobs=jobs,
            suite=suite,
            admit_notice=_admit,
        )
        report = engine.run()
    finally:
        # Whatever ended the run - a completed batch, a refusal while the candidate was
        # staged, a schema failure or a real signal - the tree this process created goes
        # away with it. A caller-supplied directory is never removed.
        _close_staging(work_root, owned)
    problems = catalog_view.validate(report, "report.v1")
    if problems:
        # A run that admitted work and cannot produce a deliverable document reports a
        # delivery failure; it is never dressed up as a zero-worker preflight.
        raise DeliveryError("report_unavailable")
    exit_code = int(report["exitCode"])
    payload = (json.dumps(report, sort_keys=True) + "\n").encode("utf-8")
    if not _write_stdout(payload):
        return _delivery_failure()
    _diagnostic(
        {
            "schemaVersion": 1,
            "kind": "summary",
            "status": report["status"],
            "exitCode": exit_code,
            "termination": report["termination"],
            "rows": [
                {
                    "ordinal": row["ordinal"],
                    "status": row["status"],
                    "sandbox": row["effects"]["sandbox"],
                    "coverage": row["coverage"],
                    "completed": row["completed"],
                    "planned": row["planned"],
                    "rule": (row["firstIssue"] or {}).get("rule"),
                }
                for row in report["rows"]
            ],
            "totals": report["totals"],
        }
    )
    return exit_code


def _verified_fields(approval: dict[str, Any] | None, runtime_facts: Any) -> dict[str, Any]:
    """Only what was actually verified before the refusal. Nothing is guessed."""
    verified: dict[str, Any] = {}
    if approval is not None:
        verified["releaseId"] = str(approval.get("releaseId", ""))
        verified["harnessReleaseSha"] = str((approval.get("harnessRelease") or {}).get("commit", ""))
        verified["catalogSha256"] = str((approval.get("catalog") or {}).get("digest", ""))
        verified["contractAssetsSha256"] = str((approval.get("contractAssets") or {}).get("digest", ""))
        verified["builderStageSha256"] = str((approval.get("builder") or {}).get("stageSha256", ""))
        verified["protection"] = dict(approval.get("protection") or {})
    if runtime_facts is not None:
        verified["runtime"] = runtime_facts.as_report()
    return verified


class DeliveryError(RuntimeError):
    """The run admitted work but no usable report document can be delivered."""


def _staging_root(requested: str) -> tuple[Path, bool]:
    """The staging root for this run and whether this process created it.

    The documented invocation names no work directory, so a run by default gets one fresh
    tree of its own: an advisory-locked private directory created with `mkdtemp` under an
    app-owned, owner-only parent. Recognized owned trees left behind under that parent by a
    run that could not be caught (a hard kill) are reaped first; a tree whose marker is held
    by a live run is left alone.

    A caller-supplied directory is used exactly as given: this process never changes its
    mode, never reaps it and never removes it.
    """
    if requested:
        supplied = Path(requested)
        try:
            info = supplied.lstat()
        except FileNotFoundError:
            supplied.mkdir(parents=True, exist_ok=True, mode=0o700)
            info = supplied.lstat()
        except OSError:
            raise VerificationError("the work directory is not usable") from None
        if not stat.S_ISDIR(info.st_mode):
            raise VerificationError("the work directory is not a directory")
        return supplied, False
    parent = _staging_parent()
    _reap_stale_runs(parent)
    try:
        created = Path(tempfile.mkdtemp(prefix=RUN_PREFIX, dir=str(parent)))
    except OSError:
        raise VerificationError("the private staging root is not usable") from None
    try:
        os.chmod(created, 0o700)
        _STATE["runLock"] = _claim_run_lock(created)
    except (OSError, VerificationError):
        # A tree this process created is never left behind, even when the marker fails.
        from simlib import fsx  # noqa: PLC0415 - the verified load path only

        fsx.destroy_private_dir(created)
        raise VerificationError("the private staging root is not usable") from None
    return created, True


def _staging_parent() -> Path:
    """The owner-only parent every default run tree is created in."""
    parent = Path(tempfile.gettempdir()) / STAGING_PARENT_NAME
    try:
        parent.mkdir(mode=0o700, exist_ok=True)
    except OSError:
        raise VerificationError("the private staging parent is not usable") from None
    try:
        info = parent.lstat()
    except OSError:
        raise VerificationError("the private staging parent is not usable") from None
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid():
        raise VerificationError("the private staging parent is not usable")
    if info.st_mode & 0o077:
        try:
            os.chmod(parent, 0o700)
        except OSError:
            raise VerificationError("the private staging parent is not private") from None
    return parent


def _claim_run_lock(root: Path) -> int:
    """Take the advisory marker inside a tree this process just created."""
    path = root / RUN_LOCK_NAME
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except OSError:
        raise VerificationError("the private staging root could not be marked") from None
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        os.close(descriptor)
        raise VerificationError("the private staging root could not be locked") from None
    return descriptor


def _release_run_lock(root: Path, descriptor: int) -> None:
    try:
        fcntl.flock(descriptor, fcntl.LOCK_UN)
    except OSError:
        pass
    try:
        os.close(descriptor)
    except OSError:
        pass
    try:
        (root / RUN_LOCK_NAME).unlink()
    except OSError:
        pass


def _reap_stale_runs(parent: Path) -> None:
    """Remove only recognized, owned, unlocked trees under the app's own parent."""
    from simlib import fsx  # noqa: PLC0415 - the verified load path only

    try:
        entries = sorted(os.scandir(parent), key=lambda entry: entry.name)
    except OSError:
        return
    for entry in entries:
        if not entry.name.startswith(RUN_PREFIX):
            continue
        try:
            info = entry.stat(follow_symlinks=False)
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid():
                continue
            marker = os.open(Path(entry.path) / RUN_LOCK_NAME, os.O_RDONLY | os.O_NOFOLLOW)
        except OSError:
            continue
        try:
            try:
                fcntl.flock(marker, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                # A live run holds its own marker; the tree is not stale.
                continue
            fsx.destroy_private_dir(entry.path)
        finally:
            try:
                os.close(marker)
            except OSError:
                pass


def _close_staging(root: Path, owned: bool) -> None:
    """Drop a tree this process created, with its marker, and nothing else."""
    if not owned:
        return
    from simlib import fsx  # noqa: PLC0415 - the verified load path only

    descriptor = _STATE.pop("runLock", None)
    if isinstance(descriptor, int):
        _release_run_lock(root, descriptor)
    fsx.destroy_private_dir(root)


def _write_stdout(payload: bytes) -> bool:
    """Write and flush the one stdout document. False means the pipe is unusable."""
    try:
        sys.stdout.buffer.write(payload)
        sys.stdout.buffer.flush()
        return True
    except (OSError, ValueError):
        return False


def _delivery_failure() -> int:
    """No usable schema on stdout: keep stdout unusable and report once on stderr.

    The write end is pointed at `/dev/null` first, so the interpreter's exit-time flush
    cannot retry onto the closed pipe and turn a clean exit 2 into a 120 with raw traceback
    text. The only stderr line is the bounded delivery diagnostic.
    """
    try:
        null_fd = os.open(os.devnull, os.O_WRONLY)
        try:
            os.dup2(null_fd, 1)
        finally:
            os.close(null_fd)
    except OSError:
        pass
    _diagnostic(
        {"schemaVersion": 1, "kind": "delivery_error", "reason": "report_unavailable", "exitCode": EXIT_DELIVERY_FAILED}
    )
    return EXIT_DELIVERY_FAILED


def _preflight(reason: str, *, approval: dict[str, Any] | None = None, runtime_facts: Any = None) -> int:
    document = {
        "schemaVersion": 1,
        "kind": "preflight",
        "scope": "fixture_only",
        "status": "inconclusive",
        "exitCode": 2,
        "reason": reason if reason in REASONS else "harness_error",
        "verified": _verified_fields(approval, runtime_facts),
        "rows": [],
    }
    if not _emit(document):
        return _delivery_failure()
    _diagnostic({"schemaVersion": 1, "kind": "summary", "status": "inconclusive", "exitCode": 2, "reason": document["reason"], "rows": []})
    return 2


def _emit(document: dict[str, Any]) -> bool:
    return _write_stdout((json.dumps(document, sort_keys=True) + "\n").encode("utf-8"))


def _diagnostic(document: dict[str, Any]) -> None:
    try:
        sys.stderr.write(json.dumps(document, sort_keys=True) + "\n")
        sys.stderr.flush()
    except OSError:
        pass


def main() -> int:
    try:
        return run(sys.argv[1:])
    except DeliveryError:
        return _delivery_failure()
    except VerificationError as error:
        if _admitted():
            # Work was already admitted, so a preflight document would be a false claim
            # that no case ran.
            return _delivery_failure()
        return _preflight(_reason_for(error), approval=_loaded_approval(), runtime_facts=_runtime_facts())
    except Exception as error:  # noqa: BLE001 - a redacted code, never a traceback
        if _admitted():
            return _delivery_failure()
        reason = _reason_for(error) if _is_harness_error(error) else "harness_" + type(error).__name__.lower()
        return _preflight(reason, approval=_loaded_approval(), runtime_facts=_runtime_facts())


def _admit() -> None:
    """A worker was launched: a later failure must not read as a zero-worker preflight."""
    _STATE["admitted"] = True


def _admitted() -> bool:
    return bool(_STATE.get("admitted"))


def _loaded_approval() -> dict[str, Any] | None:
    """The approval, only once the release verified far enough to trust it."""
    state = _STATE.get("approval")
    return state if isinstance(state, dict) else None


def _runtime_facts() -> Any:
    return _STATE.get("runtime")


_STATE: dict[str, Any] = {}


def _remember(approval: dict[str, Any], runtime_facts: Any) -> None:
    _STATE["approval"] = approval
    _STATE["runtime"] = runtime_facts


def _is_harness_error(error: Exception) -> bool:
    """A verified harness refusal names its own reason instead of a class name."""
    try:
        from simlib.fsx import HarnessError  # noqa: PLC0415 - only reachable after verification
    except Exception:  # noqa: BLE001 - an unverified load path answers with a class name
        return False
    return isinstance(error, HarnessError)


if __name__ == "__main__":
    raise SystemExit(main())
