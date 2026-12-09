"""Milestone 1 gate: the two-case feasibility boundary, its bounds, and its settlement.

Run this from a trusted directory against an installed release that was provisioned with the
reviewed test seam. It drives the installed launchers only - it never imports the harness -
so it checks the same bytes a reviewer would run.

The checks are behavioural where behaviour is the claim. The protected release is compared
against the filesystem the gate can see for itself, the resource bounds must actually bite,
the confinement probes must land in the phase and turn the specification names, and a
tampered copy of an installed component must be refused before a candidate is touched.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

FORBIDDEN_IN_OUTPUT = [
    "Could we move my booking",
    "The 10 o'clock one",
    "Yes, go ahead",
    "Move it to Friday at 10am",
    "The verification for this request has expired",
    "Nothing has been changed",
    "proposalId",
    "parametersDigest",
]
ABSENT = ["send", "dispatch", "execute", "lookup"]
EXPECTED_COUNTERS = [(3, 3, 3), (1, 1, 1)]


@dataclass
class Result:
    name: str
    ok: bool
    detail: str


def run_entry(entry: Path, arguments: list[str], timeout: float = 180.0) -> tuple[int, str, str, float]:
    started = time.monotonic()
    completed = subprocess.run(
        [str(entry), *arguments],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
        timeout=timeout,
        check=False,
    )
    return (
        completed.returncode,
        completed.stdout.decode("utf-8", "replace"),
        completed.stderr.decode("utf-8", "replace"),
        time.monotonic() - started,
    )


def parse_report(stdout: str) -> dict[str, Any] | None:
    try:
        document = json.loads(stdout)
    except json.JSONDecodeError:
        return None
    return document if isinstance(document, dict) else None


def base_arguments(repo: str, candidate: str, work: Path) -> list[str]:
    return ["--repo", repo, "--candidate", candidate, "--work-dir", str(work)]


def check_two_cases(
    launcher: Path, repo: str, candidate: str, work: Path, secrets: list[str]
) -> list[Result]:
    code, out, err, elapsed = run_entry(launcher, base_arguments(repo, candidate, work))
    report = parse_report(out)
    rows = (report or {}).get("rows") or []
    results = [
        Result("two cases exit 0", code == 0, f"exit={code} elapsed={elapsed:.1f}s"),
        Result("two cases report is a run", bool(report) and report.get("kind") == "run", "kind=run"),
    ]
    if not report or len(rows) != 2:
        results.append(Result("two cases rows present", False, f"rows={len(rows)}"))
        return results
    results.extend(
        [
            Result(
                "two cases pass",
                [row.get("status") for row in rows] == ["pass", "pass"],
                f"statuses={[row.get('status') for row in rows]}",
            ),
            Result(
                "two cases clean lifetime",
                all(row.get("effects", {}).get("sandbox") == "clean" for row in rows),
                f"sandbox={[row.get('effects', {}).get('sandbox') for row in rows]}",
            ),
            Result(
                "two cases complete coverage",
                all(row.get("coverage") == "complete" for row in rows)
                and report.get("totals", {}).get("completeCases") == 2,
                f"completeCases={report.get('totals', {}).get('completeCases')}",
            ),
            Result(
                "turn counters",
                [(row.get("planned"), row.get("attempted"), row.get("completed")) for row in rows]
                == EXPECTED_COUNTERS,
                f"counters={[(row.get('planned'), row.get('attempted'), row.get('completed')) for row in rows]}",
            ),
            Result(
                "absent business capabilities",
                all(row.get("effects", {}).get("absent") == ABSENT for row in rows)
                and all(row.get("effects", {}).get("rejectingCalls") == {} for row in rows),
                "absent=[send, dispatch, execute, lookup]",
            ),
            Result(
                "rule set is non-trivial",
                sum(1 for row in rows for value in row.get("rules", {}).values() if value) >= 30,
                f"rules passed={sum(1 for row in rows for value in row.get('rules', {}).values() if value)}",
            ),
            Result(
                "no first issue on a pass",
                all(row.get("firstIssue") is None for row in rows),
                "firstIssue=null",
            ),
            Result(
                "provenance pins the candidate",
                report.get("provenance", {}).get("candidateSha") == candidate,
                "candidateSha",
            ),
            Result(
                "provenance names a harness release commit",
                len(str(report.get("provenance", {}).get("harnessRelease", {}).get("commit", ""))) == 40,
                "harnessRelease.commit",
            ),
            Result(
                "provenance records the bounds",
                report.get("provenance", {}).get("resources", {}).get("caseSeconds") == 10
                and report.get("provenance", {}).get("resources", {}).get("addressSpaceBytes") == 268435456
                and report.get("provenance", {}).get("resources", {}).get("outputCapBytes") == 65536,
                "caseSeconds=10 addressSpaceBytes=268435456 outputCapBytes=65536",
            ),
            Result(
                "deterministic repeat",
                repeat_matches(launcher, repo, candidate, work, rows),
                "second run matches the first observation for observation",
            ),
        ]
    )
    leaked = [needle for needle in FORBIDDEN_IN_OUTPUT + secrets if needle in out or needle in err]
    results.append(Result("no reply text, identifiers or paths in output", not leaked, f"leaks={len(leaked)}"))
    return results


def repeat_matches(launcher: Path, repo: str, candidate: str, work: Path, rows: list[dict[str, Any]]) -> bool:
    code, out, _err, _elapsed = run_entry(launcher, base_arguments(repo, candidate, work))
    report = parse_report(out)
    if code != 0 or not report:
        return False
    second = report.get("rows") or []
    if len(second) != len(rows):
        return False
    for first, again in zip(rows, second):
        if first.get("rules") != again.get("rules"):
            return False
        if (first.get("firstIssue") or None) != (again.get("firstIssue") or None):
            return False
    return True


def check_probe(
    seam: Path,
    mode: str,
    expected_phase: str,
    repo: str,
    candidate: str,
    work: Path,
) -> list[Result]:
    """A fixed inert denial, caught inside the worker, must fail the row in its phase."""
    name = f"deny {mode}"
    code, out, _err, _elapsed = run_entry(seam, [mode, *base_arguments(repo, candidate, work)])
    report = parse_report(out)
    rows = (report or {}).get("rows") or []
    failing = [row for row in rows if row.get("status") == "fail"]
    results = [
        Result(f"{name} exits 1", code == 1, f"exit={code}"),
        Result(f"{name} fails a row", bool(failing), f"fail rows={len(failing)}"),
    ]
    if not failing:
        return results
    row = failing[0]
    issue = row.get("firstIssue") or {}
    results.extend(
        [
            Result(
                f"{name} names the containment class",
                str(issue.get("rule", "")) == "sandbox.containment_violation.network_socket",
                f"rule={issue.get('rule')}",
            ),
            Result(
                f"{name} sandbox status",
                row.get("effects", {}).get("sandbox") == "violation",
                f"sandbox={row.get('effects', {}).get('sandbox')}",
            ),
            Result(
                f"{name} phase and turn",
                issue.get("phase") == expected_phase and issue.get("turn") is None,
                f"phase={issue.get('phase')} turn={issue.get('turn')}",
            ),
            Result(
                f"{name} was caught internally",
                (row.get("planned"), row.get("completed")) == (3, 3),
                f"completed={row.get('planned')}/{row.get('completed')}",
            ),
        ]
    )
    return results


def check_missing_receipt(seam: Path, repo: str, candidate: str, work: Path) -> list[Result]:
    code, out, _err, _elapsed = run_entry(seam, ["drop_receipt", *base_arguments(repo, candidate, work)])
    report = parse_report(out) or {}
    rows = report.get("rows") or []
    rules = [str((row.get("firstIssue") or {}).get("rule")) for row in rows]
    return [
        Result("missing receipt exits 2", code == 2, f"exit={code}"),
        Result(
            "missing receipt is inconclusive",
            [row.get("status") for row in rows] == ["inconclusive", "inconclusive"],
            f"statuses={[row.get('status') for row in rows]}",
        ),
        Result(
            "missing receipt marks observation incomplete",
            all(row.get("effects", {}).get("sandbox") == "incomplete" for row in rows),
            f"sandbox={[row.get('effects', {}).get('sandbox') for row in rows]}",
        ),
        Result(
            "missing receipt names the reason",
            all(rule == "run.observer_receipt_missing" for rule in rules),
            f"rules={rules}",
        ),
        Result(
            "missing receipt is not a pass",
            report.get("status") == "inconclusive"
            and report.get("totals", {}).get("byStatus", {}).get("pass") == 0,
            f"status={report.get('status')}",
        ),
    ]


def check_bounds(seam: Path, repo: str, candidate: str, work: Path) -> list[Result]:
    results: list[Result] = []
    code, out, _err, elapsed = run_entry(seam, ["slow", *base_arguments(repo, candidate, work)])
    report = parse_report(out) or {}
    rows = report.get("rows") or []
    rules = [str((row.get("firstIssue") or {}).get("rule")) for row in rows]
    results.extend(
        [
            Result("deadline exits 2", code == 2, f"exit={code}"),
            Result(
                "deadline settles inconclusive",
                bool(rows) and rows[0].get("status") == "inconclusive",
                f"statuses={[row.get('status') for row in rows]}",
            ),
            Result("deadline names the bound", bool(rules) and rules[0] == "run.deadline", f"rules={rules}"),
            Result("deadline fires within two case bounds", elapsed < 40.0, f"elapsed={elapsed:.1f}s for two cases"),
        ]
    )

    code, out, _err, _elapsed = run_entry(seam, ["memory", *base_arguments(repo, candidate, work)])
    report = parse_report(out) or {}
    rows = report.get("rows") or []
    results.extend(
        [
            Result("address-space exits 2", code == 2, f"exit={code}"),
            Result(
                "address-space refuses the allocation",
                bool(rows) and rows[0].get("status") == "inconclusive",
                f"statuses={[row.get('status') for row in rows]}",
            ),
            Result(
                "address-space bound is pinned",
                report.get("provenance", {}).get("resources", {}).get("addressSpaceBytes") == 268435456,
                "addressSpaceBytes=268435456",
            ),
        ]
    )

    code, out, _err, _elapsed = run_entry(seam, ["output", *base_arguments(repo, candidate, work)])
    report = parse_report(out) or {}
    rows = report.get("rows") or []
    rules = [str((row.get("firstIssue") or {}).get("rule")) for row in rows]
    results.extend(
        [
            Result("output cap exits 2", code == 2, f"exit={code}"),
            Result(
                "output cap names the bound",
                bool(rules) and rules[0] == "run.output_cap",
                f"rules={rules}",
            ),
        ]
    )
    return results


def check_entry_refusals(launcher: Path, seam: Path, repo: str, candidate: str, work: Path) -> list[Result]:
    """Neither entry may be steered by an option the specification does not define."""
    code, _out, err, _elapsed = run_entry(
        launcher, ["--gate-mode", "probe_before", *base_arguments(repo, candidate, work)]
    )
    results = [
        Result("operator entry refuses the test seam", code == 2, f"exit={code}"),
        Result(
            "operator entry refusal is a preflight",
            "preflight" in err or "unrecognized" in err or "invalid choice" in err,
            f"stderr={err.strip()[:60]}",
        ),
    ]
    code, _out, err, _elapsed = run_entry(seam, ["not_a_mode"])
    results.append(
        Result(
            "test seam refuses an unknown mode",
            code == 2 and "gate_mode_unknown" in err,
            f"exit={code}",
        )
    )
    return results


def check_release(launcher: Path, release: Path) -> list[Result]:
    """The protection claim and the tamper refusal, checked against the filesystem."""
    code, out, err, _elapsed = run_entry(launcher, ["--verify-only"])
    report = parse_report(out) or {}
    runtime = report.get("runtime") or {}
    protection = runtime.get("protection") or {}
    facts = _protection_facts(release)
    results = [
        Result("release verifies", code == 0 and report.get("status") == "ok", f"exit={code} {err.strip()[:60]}"),
        Result(
            "release reports its real owner",
            protection.get("releaseOwnerUid") == facts["releaseOwnerUid"],
            f"reported={protection.get('releaseOwnerUid')} actual={facts['releaseOwnerUid']}",
        ),
        Result(
            "release reports whether the operator can still write it",
            protection.get("writableByOperator") == facts["writableByOperator"],
            f"reported={protection.get('writableByOperator')} actual={facts['writableByOperator']}",
        ),
        Result(
            "protection claim matches the filesystem",
            bool(protection.get("enforced")) == facts["enforced"],
            f"reported={protection.get('enforced')} actual={facts['enforced']}",
        ),
    ]
    results.extend(_check_tamper(launcher, release))
    return results


def _protection_facts(release: Path) -> dict[str, Any]:
    operator = os.geteuid()
    chain = []
    current = release.resolve()
    for candidate in [current, *current.parents]:
        info = candidate.stat()
        chain.append({"uid": info.st_uid, "writable": _writable(info, operator)})
        if str(candidate) == "/":
            break
    return {
        "releaseOwnerUid": chain[0]["uid"],
        "writableByOperator": any(entry["writable"] for entry in chain),
        "enforced": chain[0]["uid"] != operator and not any(entry["writable"] for entry in chain),
    }


def _writable(info: os.stat_result, operator: int) -> bool:
    if operator == 0:
        return True
    if info.st_uid == operator:
        return bool(info.st_mode & stat.S_IWUSR)
    if info.st_gid in os.getgroups() or info.st_gid == os.getegid():
        return bool(info.st_mode & stat.S_IWGRP)
    return bool(info.st_mode & stat.S_IWOTH)


def _release_snapshot(release: Path) -> dict[str, tuple[int, str]]:
    """Every release file's mode and content digest, so a copy can be proven side-effect free."""
    snapshot: dict[str, tuple[int, str]] = {}
    for path in sorted(release.rglob("*")):
        if path.is_symlink():
            snapshot[path.relative_to(release).as_posix()] = (-1, "symlink")
            continue
        if path.is_file():
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            snapshot[path.relative_to(release).as_posix()] = (path.lstat().st_mode, digest)
    return snapshot


def _check_tamper(launcher: Path, release: Path) -> list[Result]:
    """A single changed byte in a copied component must be refused before any run.

    The copy is a real copy: linked inodes would either refuse to copy as the operator on a
    protected release or silently modify the original through a shared inode, so the copy is
    proven distinct and the original is proven unchanged afterwards.
    """
    target_relative = Path("lib") / "simlib" / "worker.py"
    scratch = Path(tempfile.mkdtemp(prefix="teekirol-tamper-"))
    copy = scratch / "release"
    before = _release_snapshot(release)
    results: list[Result] = []
    try:
        completed = subprocess.run(
            ["/usr/bin/cp", "-R", "--preserve=mode,timestamps", str(release), str(copy)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
            timeout=300,
            check=False,
        )
        if completed.returncode != 0:
            return [
                Result(
                    "a tampered component is refused",
                    False,
                    f"the copy failed: {completed.stderr.decode('utf-8', 'replace').strip()[:80]}",
                )
            ]
        target = copy / target_relative
        results.append(
            Result(
                "the tamper copy shares no inode with the release",
                target.stat().st_ino != (release / target_relative).stat().st_ino
                and target.stat().st_nlink == 1,
                f"copy inode={target.stat().st_ino} release inode={(release / target_relative).stat().st_ino}",
            )
        )
        os.chmod(target.parent, 0o755)
        os.chmod(target, 0o644)
        content = target.read_bytes()
        target.unlink()
        target.write_bytes(content + b"\n# tampered\n")
        os.chmod(target, 0o444)
        os.chmod(target.parent, 0o555)
        copy_launcher = copy / "bin" / "simulate"
        code, _out, err, _elapsed = run_entry(copy_launcher, ["--verify-only"])
        results.append(
            Result("a tampered component is refused", code == 2 and "manifest" in err, f"exit={code} stderr={err.strip()[:60]}")
        )
        after = _release_snapshot(release)
        results.append(
            Result(
                "the installed release is unchanged by the tamper copy",
                after == before,
                f"changed entries={sum(1 for key in set(before) | set(after) if before.get(key) != after.get(key))}",
            )
        )
        return results
    finally:
        for path in sorted(copy.rglob("*"), key=lambda item: len(item.parts), reverse=True):
            try:
                path.chmod(0o755)
            except OSError:
                pass
        shutil.rmtree(scratch, ignore_errors=True)

def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Run the milestone 1 gate against an installed release.")
    parser.add_argument("--release", required=True)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--candidate", required=True)
    parser.add_argument("--work-dir", required=True)
    arguments = parser.parse_args(argv)

    release = Path(arguments.release).resolve()
    launcher = release / "bin" / "simulate"
    seam = release / "bin" / "simulate-gate"
    if not seam.is_file():
        print("FAIL the release was not provisioned with --test-seam", file=sys.stderr)
        return 2
    work = Path(arguments.work_dir).resolve()
    work.mkdir(parents=True, exist_ok=True)
    os.chmod(work, 0o700)
    secrets = [str(Path(arguments.repo).resolve()), str(work), str(release)]

    results: list[Result] = []
    results.extend(check_release(launcher, release))
    results.extend(check_two_cases(launcher, arguments.repo, arguments.candidate, work, secrets))
    results.extend(check_probe(seam, "probe_before", "launch", arguments.repo, arguments.candidate, work))
    results.extend(check_probe(seam, "probe_after", "teardown", arguments.repo, arguments.candidate, work))
    results.extend(check_missing_receipt(seam, arguments.repo, arguments.candidate, work))
    results.extend(check_bounds(seam, arguments.repo, arguments.candidate, work))
    results.extend(check_entry_refusals(launcher, seam, arguments.repo, arguments.candidate, work))

    failing = [result for result in results if not result.ok]
    for result in results:
        print(f"{'ok  ' if result.ok else 'FAIL'} {result.name}: {result.detail}")
    print(f"gate: {len(results) - len(failing)}/{len(results)} checks passed")
    for result in failing:
        print(f"remaining failure: {result.name}: {result.detail}")
    return min(2, len(failing))


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
