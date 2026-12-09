"""Per-case orchestration: stage blobs, launch one confined worker per case, settle once.

Every case gets a fresh worker process. The supervisor holds the only reference to the
seccomp listener, enforces the case deadline, the address-space bound and the aggregate
output cap, and settles a row only after the worker has exited on its own, its output has
been drained to end-of-file, and the observer has reported its drain.

Nothing is killed on the success path. A worker that has produced a valid `done` frame is
left to finish by itself under the original absolute deadline; only a worker that outlives
that deadline, a batch that exhausts its deadline, or an observer that lost coverage is
killed, and then the row is inconclusive rather than passing. A pass therefore always means:
observed lifetime, natural exit, receipt zero, output accounted for.

Cases run up to `jobs` at a time, one thread and one worker each, and every row is settled
exactly once in input order. Settlement applies the specification's precedence: a witnessed
containment violation first, then the earliest turn and the checker's rule order, then the
earliest unresolved infrastructure stage.
"""

from __future__ import annotations

import datetime
import os
import select
import shutil
import signal
import socket
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import fsx, gitstage, ipc, resources
from .catalog import CasePlan
from .checker import Checker, first_failing, ordered_rules, rule_position
from .fsx import HarnessError
from .observer import SandboxObserver

ABSENT_CAPABILITIES = ["send", "dispatch", "execute", "lookup"]
SANDBOX_USERBASE = "/no-user-site"
OUTPUT_SCHEMAS = frozenset({"outbound-message", "action-proposal", "confirmation"})
KNOWN_STAGES = frozenset({"setup", "import", "input", "turn", "output", "protocol"})
KNOWN_CODES = frozenset(
    {
        "configuration_unreadable",
        "unknown_gate_mode",
        "contract_runtime_unavailable",
        "provider_not_injected",
        "candidate_import_failed",
        "request_not_built",
        "input_contract_rejected",
        "candidate_exception",
        "resource_bound",
        "unexpected_operation",
    }
)
KNOWN_OPS = frozenset(
    {"hello", "ready", "turn_ready", "result", "done", "error", "candidate_contract_violation", "aborted", "protocol_error"}
)
PHASE_ORDER = {phase: index for index, phase in enumerate(("setup", "launch", "input", "turn", "teardown"))}
EXIT_POLL_SECONDS = 0.01
SCHEDULER_TICK_SECONDS = 0.02
THREAD_JOIN_SECONDS = 30.0
#: How long a blocked wait re-checks the cancellation marker, so a real signal is noticed
#: promptly instead of after the case's full deadline.
CANCEL_TICK_SECONDS = 0.05
#: Output read after a kill, so nothing a dying worker wrote is discarded.
CANCEL_DRAIN_SECONDS = 5.0
#: How long the supervisor waits for a pre-turn denial to reach the observer thread.
EARLY_VIOLATION_SECONDS = 0.3
#: The one descriptor number the worker receives, after the explicit DUP2 file actions.
CONTROL_FD = 3
DESCRIPTOR_LIMIT = 64
GATE_MODES = frozenset(
    {
        "drop_receipt",
        "memory",
        "output",
        "probe_after",
        "probe_before",
        "slow",
        "batch",
        "interrupt",
        "profile",
        "protocol",
        "interpret",
    }
)
#: Modes that exercise one case's bound, so later cases in the same batch prove isolation.
FIRST_CASE_MODES = frozenset({"memory", "output", "profile", "protocol", "interpret"})
#: The early denial seam: an admitted explicit suite sends it to its first case only, so a
#: later case proves the stop did not spread. The archived two-case catalog keeps the seam on
#: every case and settles the denial without stopping the case, as the milestone 1 gate reads.
EARLY_CASE_MODES = frozenset({"probe_before"})


@dataclass
class Gate:
    """The reviewed test-only seam. An ordinary run has no mode at all."""

    mode: str | None = None

    def worker_view(self, ordinal: int, *, explicit_suite: bool = True) -> str:
        if self.mode is None:
            return ""
        if self.mode in FIRST_CASE_MODES and ordinal != 1:
            return ""
        if self.mode in EARLY_CASE_MODES and explicit_suite and ordinal != 1:
            return ""
        if self.mode in {"batch", "interrupt"}:
            return ""
        return self.mode

    def profile_override(self, ordinal: int) -> bool:
        return self.mode == "profile" and ordinal == 1

    def describe(self) -> dict[str, Any]:
        return {"mode": self.mode}


@dataclass
class CaseOutcome:
    status: str = "inconclusive"
    planned: int = 0
    attempted: int = 0
    completed: int = 0
    launched: bool = False
    rules: dict[str, bool] = field(default_factory=dict)
    turn_failures: list[tuple[int, str]] = field(default_factory=list)
    issue: dict[str, Any] | None = None
    sandbox: str = "not_started"
    observed_lifetime: bool = False
    violations: list[dict[str, Any]] = field(default_factory=list)


class Supervisor:
    def __init__(
        self,
        *,
        release_root: Path,
        approval: dict[str, Any],
        approval_digest: str,
        manifest_digest: str,
        runtime_facts: Any,
        catalog: Any,
        checker: Checker,
        repository: str,
        candidate: str,
        work_root: Path,
        gate: Gate,
        keep_work: bool = False,
        jobs: int = resources.JOBS,
        suite: Any = None,
        admit_notice: Any = None,
    ) -> None:
        self.release_root = release_root
        self.approval = approval
        self.approval_digest = approval_digest
        self.manifest_digest = manifest_digest
        self.runtime_facts = runtime_facts
        self.catalog = catalog
        self.checker = checker
        self.repository = repository
        self.candidate = candidate
        self.work_root = work_root
        self.gate = gate
        self.keep_work = keep_work
        self.suite = suite
        self._admit_notice = admit_notice
        self.production_bounds = resources.Bounds().with_jobs(resources.validate_jobs(jobs))
        self.bounds = self.production_bounds
        #: A witnessed pre-turn denial stops the case only when the run was given an explicit
        #: suite. The archived catalog path keeps deciding every turn it planned.
        self.early_stop = gate.mode in EARLY_CASE_MODES and suite is not None
        if gate.mode == "batch":
            self.bounds = self.bounds.with_batch_seconds(resources.GATE_BATCH_SECONDS)
        self._lock = threading.Lock()
        self._live: dict[int, int] = {}
        self._cancel_reason: str | None = None
        self._signalled: int | None = None
        self._outcomes: dict[int, CaseOutcome] = {}

    # -- entry -------------------------------------------------------------

    def run(self) -> dict[str, Any]:
        disagreements = self.production_bounds.disagreements(self.approval.get("resources", {}))
        if disagreements:
            raise HarnessError("resources_pinned")
        previous = self._install_signal_handlers()
        run_dir = fsx.ensure_private_dir(self.work_root / f"run-{os.getpid()}")
        try:
            return self._execute(run_dir)
        finally:
            # Whatever happened - a completed batch, a refusal while staging, a real signal -
            # the run's own private tree goes away with it.
            self._cancel("interrupted")
            self._join_all()
            self._restore_signal_handlers(previous)
            if not self.keep_work:
                self._destroy(run_dir)

    def _install_signal_handlers(self) -> dict[int, Any]:
        """Install handlers that only set a marker. The scheduler does the work."""
        previous: dict[int, Any] = {}
        for number in (signal.SIGINT, signal.SIGTERM):
            try:
                previous[number] = signal.signal(number, self._on_signal)
            except (ValueError, OSError):
                pass
        return previous

    def _restore_signal_handlers(self, previous: dict[int, Any]) -> None:
        for number, handler in previous.items():
            try:
                signal.signal(number, handler)
            except (ValueError, OSError):
                pass

    def _on_signal(self, signum: int, frame: Any) -> None:
        # A signal handler must not take the lock, kill children or touch the channel. It
        # records the request; the scheduler loop cancels and reaps.
        self._signalled = signum

    def _execute(self, run_dir: Path) -> dict[str, Any]:
        started = time.monotonic()
        git = gitstage.TrustedGit(
            self.approval["runtime"]["git"]["path"],
            self.repository,
            home=fsx.ensure_private_dir(run_dir / "git-home"),
        )
        commit = git.resolve_commit(self.candidate)
        allow = self.approval["candidateAllowlist"]
        candidate_tree = gitstage.stage_tree(
            git=git,
            commit=commit,
            paths=list(allow["candidatePaths"]),
            strip_prefix=str(allow["candidatePrefix"]),
            destination=run_dir / "candidate",
        )
        contracts_tree = gitstage.stage_tree(
            git=git,
            commit=commit,
            paths=list(allow["contractPaths"]),
            strip_prefix=str(allow["contractsPrefix"]),
            destination=run_dir / "contracts",
        )
        cases = tuple(self.suite.cases) if self.suite is not None else self.catalog.cases()
        batch_deadline = started + self.bounds.batch_seconds
        rows: list[dict[str, Any]] = []
        outcomes: dict[int, CaseOutcome] = {}
        try:
            outcomes = self._schedule(
                cases=cases,
                run_dir=run_dir,
                candidate_root=candidate_tree.root,
                contracts_root=contracts_tree.root,
                batch_deadline=batch_deadline,
            )
        finally:
            self._join_all()
        for ordinal, case in enumerate(cases, start=1):
            outcome = outcomes.get(ordinal)
            if outcome is None:
                rows.append(self._unstarted_row(ordinal, case, self._unstarted_reason(batch_deadline)))
            else:
                rows.append(self._row(ordinal, case, outcome))
        decided = sum(1 for ordinal in range(1, len(cases) + 1) if ordinal in outcomes)
        provenance = self._provenance(commit, candidate_tree.digest, contracts_tree.digest)
        totals = self._totals(rows)
        status, exit_code = self._verdict(totals, rows)
        report = {
            "schemaVersion": 1,
            "kind": "run",
            "scope": "fixture_only",
            "termination": "completed" if decided == len(cases) else "interrupted",
            "status": status,
            "exitCode": exit_code,
            "provenance": provenance,
            "rows": rows,
            "totals": totals,
        }
        return report

    # -- scheduling --------------------------------------------------------

    def _schedule(
        self,
        *,
        cases: tuple[CasePlan, ...],
        run_dir: Path,
        candidate_root: Path,
        contracts_root: Path,
        batch_deadline: float,
    ) -> dict[int, CaseOutcome]:
        pending = list(range(1, len(cases) + 1))
        threads: dict[int, threading.Thread] = {}
        interrupt_at = (
            time.monotonic() + resources.GATE_INTERRUPT_SECONDS if self.gate.mode == "interrupt" else None
        )
        while True:
            if self._signalled is not None and self._cancel_reason is None:
                self._cancel("interrupted")
            if interrupt_at is not None and time.monotonic() >= interrupt_at and self._cancel_reason is None:
                self._cancel("interrupted")
            if self._cancel_reason is None and time.monotonic() >= batch_deadline and pending:
                self._cancel("batch_deadline")
            while pending and len(threads) < self.bounds.jobs and self._cancel_reason is None:
                if time.monotonic() >= batch_deadline:
                    self._cancel("batch_deadline")
                    break
                ordinal = pending.pop(0)
                thread = threading.Thread(
                    target=self._case_thread,
                    args=(ordinal, cases[ordinal - 1], run_dir, candidate_root, contracts_root, batch_deadline),
                    name=f"sim-case-{ordinal}",
                    daemon=True,
                )
                threads[ordinal] = thread
                thread.start()
            finished = [ordinal for ordinal, thread in threads.items() if not thread.is_alive()]
            for ordinal in finished:
                threads.pop(ordinal)
            if not threads:
                if not pending or self._cancel_reason is not None:
                    break
                continue
            time.sleep(SCHEDULER_TICK_SECONDS)
        self._join_all()
        with self._lock:
            return dict(self._outcomes)

    def _case_thread(
        self,
        ordinal: int,
        case: CasePlan,
        run_dir: Path,
        candidate_root: Path,
        contracts_root: Path,
        batch_deadline: float,
    ) -> None:
        try:
            outcome = self._run_case(
                ordinal=ordinal,
                case=case,
                run_dir=run_dir,
                candidate_root=candidate_root,
                contracts_root=contracts_root,
                batch_deadline=batch_deadline,
            )
        except BaseException:  # noqa: BLE001 - an internal fault is an inconclusive row, never a pass
            outcome = CaseOutcome(
                planned=len(case.turns),
                issue={"phase": "launch", "turn": None, "rule": "harness.internal"},
                sandbox="not_started",
            )
            outcome.status = "inconclusive"
        with self._lock:
            self._outcomes[ordinal] = outcome

    def _join_all(self) -> None:
        deadline = time.monotonic() + THREAD_JOIN_SECONDS
        for thread in list(threading.enumerate()):
            if not thread.name.startswith("sim-case-"):
                continue
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            thread.join(remaining)
        if any(thread.name.startswith("sim-case-") for thread in threading.enumerate()):
            self._cancel("interrupted")

    def _cancel(self, reason: str) -> None:
        with self._lock:
            if self._cancel_reason is None:
                self._cancel_reason = reason
            pids = list(self._live.values())
        for pid in pids:
            try:
                os.kill(pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass

    def _unstarted_reason(self, batch_deadline: float) -> str:
        if self._cancel_reason == "interrupted":
            return "interrupted"
        if self._cancel_reason == "batch_deadline":
            return "batch_deadline"
        if time.monotonic() >= batch_deadline:
            return "batch_deadline"
        return "interrupted"

    # -- one case ----------------------------------------------------------

    def _run_case(
        self,
        *,
        ordinal: int,
        case: CasePlan,
        run_dir: Path,
        candidate_root: Path,
        contracts_root: Path,
        batch_deadline: float,
    ) -> CaseOutcome:
        outcome = CaseOutcome(planned=len(case.turns))
        if not case.turns:
            outcome.issue = {"phase": "setup", "turn": None, "rule": "run.unsupported_history"}
            outcome.status = "inconclusive"
            return outcome
        profile = self.catalog.profile(case.profile)
        if self.gate.profile_override(ordinal):
            profile = dict(profile)
            corrupted = dict(profile["case"])
            corrupted["companyId"] = "00000000-0000-4000-8000-00000000dead"
            profile["case"] = corrupted
        profile_rules = self.checker.validate_profile(
            profile, fixed_read_at=self.catalog.turn_timestamp(1)
        )
        outcome.rules.update(profile_rules)
        failing_profile = first_failing(profile_rules)
        if failing_profile is not None:
            outcome.issue = {"phase": "setup", "turn": None, "rule": "setup.profile_inconsistent"}
            outcome.status = "inconclusive"
            return outcome

        case_dir = fsx.ensure_private_dir(run_dir / f"case-{ordinal}")
        config_path = case_dir / "case.json"
        fsx.write_json(
            config_path,
            {
                "profile": profile,
                "channel": self.catalog.channel,
                "contractVersion": self.catalog.contract_version,
                "provider": self.catalog.provider,
                "gateMode": self.gate.worker_view(ordinal, explicit_suite=self.suite is not None),
            },
            mode=0o444,
        )
        launch: dict[str, Any] | None = None
        observer: SandboxObserver | None = None
        receipt: dict[str, Any] | None = None
        process: dict[str, Any] = {}
        deadline = min(time.monotonic() + self.bounds.case_seconds, batch_deadline)
        try:
            launch = self._launch(
                ordinal=ordinal,
                config_path=config_path,
                candidate_root=candidate_root,
                contracts_root=contracts_root,
            )
            launch["deadline"] = deadline
            outcome.launched = True
            listener = self._await_observer(launch, deadline)
            observer = SandboxObserver(listener)
            observer.verify_and_start()
            observer.set_phase("launch")
            self._send(launch, {"op": "observer_ready"})
            ready = self._await_turn(launch, deadline)
            if ready is None or ready.get("op") != "ready":
                outcome.issue = outcome.issue or {
                    "phase": "launch",
                    "turn": None,
                    "rule": self._abort_rule(launch, deadline) if ready is None else f"run.{self._failure_rule(ready)}",
                }
            elif self.early_stop and self._await_early_violation(observer, wait=True):
                # A containment violation is already witnessed before turn 1 is released.
                # Every later turn would be released into a case that cannot pass, so the
                # case stops here; teardown still drains and the row settles as a failure.
                pass
            else:
                self._turns(launch, observer, ordinal, case, profile, outcome, deadline)
                if outcome.issue is None and not outcome.turn_failures:
                    self._finish(launch, observer, outcome, deadline)
        except HarnessError as error:
            if self._cancel_reason is not None:
                # The run was cancelled while this case was still starting: the honest
                # reason is the cancellation, not the handshake it interrupted.
                outcome.issue = outcome.issue or {
                    "phase": "launch",
                    "turn": None,
                    "rule": self._teardown_rule(),
                }
            else:
                outcome.issue = outcome.issue or {
                    "phase": "launch",
                    "turn": None,
                    "rule": f"run.{self._reason_code(error)}",
                }
        finally:
            if launch is not None:
                receipt, process = self._teardown(launch, observer, outcome, deadline)
                with self._lock:
                    self._live.pop(ordinal, None)

        witnessed = list((receipt or {}).get("violations") or [])
        if self.gate.mode == "drop_receipt":
            # The gate withholds the receipt, not the evidence: a witnessed violation still
            # has to be able to settle the row as a failure.
            receipt = None
        outcome.violations = witnessed
        outcome.sandbox = self._sandbox_status(receipt, witnessed=witnessed, launched=outcome.launched)
        outcome.observed_lifetime = self._lifetime_observed(receipt)
        if process:
            self._process_issue(outcome, process)
        if receipt is not None and receipt.get("lost") and outcome.issue is None:
            outcome.issue = {"phase": "teardown", "turn": None, "rule": "run.observer_lost"}
        if self.gate.mode == "drop_receipt":
            outcome.issue = outcome.issue or {
                "phase": "teardown",
                "turn": None,
                "rule": "run.observer_receipt_missing",
            }
        self._settle(outcome)
        return outcome

    def _await_early_violation(self, observer: SandboxObserver, *, wait: bool) -> bool:
        """Did a containment violation land before the first turn was released?

        The observer records asynchronously, so a probe the worker made just before it said
        it was ready can still be in flight here. Waiting the short grace window is what makes
        "stop before releasing a turn into a case that is already failed" deterministic.
        """
        end = time.monotonic() + (EARLY_VIOLATION_SECONDS if wait else 0.0)
        while True:
            if observer.violations():
                return True
            if time.monotonic() >= end or self._cancel_reason is not None:
                return False
            time.sleep(SCHEDULER_TICK_SECONDS)

    def _turns(
        self,
        launch: dict[str, Any],
        observer: SandboxObserver,
        ordinal: int,
        case: CasePlan,
        profile: dict[str, Any],
        outcome: CaseOutcome,
        deadline: float,
    ) -> None:
        state: dict[str, Any] = {}
        for turn, plan in enumerate(case.turns, start=1):
            observer.set_phase("turn", turn)
            requested_at = self.catalog.turn_timestamp(turn)
            inbound = plan.inbound if isinstance(plan.inbound, dict) else {}
            try:
                self._send(launch, {"op": "turn", "turn": turn, "inbound": inbound})
            except HarnessError:
                outcome.issue = outcome.issue or {
                    "phase": "turn",
                    "turn": turn,
                    "rule": self._control_loss_rule(),
                }
                return
            outcome.attempted = turn
            frame = self._await_turn(launch, deadline)
            if frame is None:
                outcome.issue = outcome.issue or {"phase": "turn", "turn": turn, "rule": self._abort_rule(launch, deadline)}
                return
            if frame.get("op") == "turn_ready":
                echoed = frame.get("inbound") if isinstance(frame.get("inbound"), dict) else {}
                request_document = frame.get("request") if isinstance(frame.get("request"), dict) else {}
                input_rules = self.checker.validate_inputs(
                    profile=profile,
                    plan_text=plan.text,
                    turn=turn,
                    ordinal=ordinal,
                    inbound=inbound,
                    echoed=echoed,
                    request=request_document,
                )
                outcome.rules.update({f"turn{turn}.{key}": value for key, value in input_rules.items()})
                failing = first_failing(input_rules)
                if failing is not None:
                    outcome.issue = outcome.issue or {"phase": "input", "turn": turn, "rule": failing}
                    self._send(launch, {"op": "abort"})
                    return
                self._send(launch, {"op": "proceed"})
                frame = self._await_turn(launch, deadline)
                if frame is None:
                    outcome.issue = outcome.issue or {
                        "phase": "turn",
                        "turn": turn,
                        "rule": self._abort_rule(launch, deadline),
                    }
                    return
            operation = frame.get("op")
            if operation == "candidate_contract_violation":
                schema = str(frame.get("schema", ""))
                safe = schema if schema in OUTPUT_SCHEMAS else "unexpected-output"
                outcome.turn_failures.append((turn, f"candidate.output-contract.{safe}"))
                outcome.completed = turn
                return
            if operation != "result":
                outcome.issue = outcome.issue or {
                    "phase": "turn",
                    "turn": turn,
                    "rule": f"run.{self._failure_rule(frame)}",
                }
                return
            observation = frame.get("observation") if isinstance(frame.get("observation"), dict) else {}
            rules, state = self.checker.score(
                expectation=self.catalog.expectation(plan.expect),
                observation=observation,
                state=state,
                requested_at=requested_at,
                actor_id=str(profile["actor"]["actorId"]),
                plan_text=plan.text,
                interpreted=frame.get("interpreted"),
                interpret_calls=frame.get("interpretCalls"),
            )
            outcome.rules.update({f"turn{turn}.{key}": value for key, value in rules.items()})
            outcome.completed = turn
            failing = first_failing(rules)
            if failing is not None:
                outcome.turn_failures.append((turn, f"expectation.{failing}"))
                return

    def _finish(
        self,
        launch: dict[str, Any],
        observer: SandboxObserver,
        outcome: CaseOutcome,
        deadline: float,
    ) -> None:
        observer.set_phase("teardown")
        try:
            self._send(launch, {"op": "finish"})
        except HarnessError:
            outcome.issue = outcome.issue or {
                "phase": "teardown",
                "turn": None,
                "rule": self._control_loss_rule(),
            }
            return
        frame = self._await_turn(launch, deadline)
        if frame is None or frame.get("op") != "done":
            outcome.issue = outcome.issue or {"phase": "teardown", "turn": None, "rule": "run.teardown_incomplete"}
            return
        launch["done"] = True

    # -- launch, observation, teardown -------------------------------------

    def _launch(
        self,
        *,
        ordinal: int,
        config_path: Path,
        candidate_root: Path,
        contracts_root: Path,
    ) -> dict[str, Any]:
        approval = self.approval
        runtime = approval["runtime"]
        bwrap = str(runtime["bwrap"]["path"])
        release = self.release_root
        library_binds: list[str] = []
        for path in sorted(str(item) for item in runtime["libraries"]):
            library_binds.extend(["--ro-bind", path, path])
        arguments = [
            bwrap,
            "--unshare-all",
            "--die-with-parent",
            "--new-session",
            "--clearenv",
            "--cap-drop",
            "ALL",
            "--setenv",
            "PATH",
            "/runtime/bin",
            "--setenv",
            "PYTHONHASHSEED",
            "0",
            "--setenv",
            "PYTHONDONTWRITEBYTECODE",
            "1",
            "--setenv",
            "PYTHONUSERBASE",
            SANDBOX_USERBASE,
            "--setenv",
            "PYTHONNOUSERSITE",
            "1",
            "--setenv",
            "TEEKIROL_SHARED_TYPES_DIR",
            "/contracts",
            "--setenv",
            "LC_ALL",
            "C",
            *library_binds,
            "--ro-bind",
            str(runtime["loader"]["path"]),
            "/lib64/ld-linux-x86-64.so.2",
            "--ro-bind",
            str(release / "runtime" / "python"),
            "/runtime",
            "--ro-bind",
            str(release / "runtime" / "venv"),
            "/venv",
            "--ro-bind",
            str(release / "lib"),
            "/share/lib",
            "--ro-bind",
            str(candidate_root),
            "/candidate",
            "--ro-bind",
            str(contracts_root),
            "/contracts",
            "--ro-bind",
            str(config_path),
            "/case.json",
            "--chdir",
            "/",
            "/runtime/bin/python3.12",
            "-I",
            "-S",
            "-B",
            "/share/lib/worker_main.py",
        ]
        prlimit = str(runtime["prlimit"]["path"])
        control_parent, control_child = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        read_fd, write_fd = os.pipe()
        spawn_arguments = [
            prlimit,
            f"--as={self.bounds.address_space_bytes}",
            "--core=0",
            "--fsize=0",
            f"--nofile={DESCRIPTOR_LIMIT}",
            "--",
            *arguments,
            str(CONTROL_FD),
            "/case.json",
        ]
        actions = [
            # The pinned wrapper sets the hard limits before the sandbox, then execs it. Only
            # these descriptors exist in the child: stdin, the output pipe and one control
            # descriptor at a fixed number. Everything else in the parent is non-inheritable.
            (os.POSIX_SPAWN_DUP2, write_fd, 1),
            (os.POSIX_SPAWN_DUP2, write_fd, 2),
            (os.POSIX_SPAWN_DUP2, control_child.fileno(), CONTROL_FD),
            (os.POSIX_SPAWN_OPEN, 0, os.devnull, os.O_RDONLY, 0),
        ]
        try:
            pid = os.posix_spawn(
                prlimit,
                spawn_arguments,
                {"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
                file_actions=actions,
            )
        except OSError as error:
            control_parent.close()
            control_child.close()
            os.close(read_fd)
            os.close(write_fd)
            raise HarnessError("worker_launch_failed") from error
        control_child.close()
        os.close(write_fd)
        os.set_blocking(read_fd, False)
        with self._lock:
            self._live[ordinal] = pid
        if self._admit_notice is not None:
            # From here a case exists, so a later failure can never be reported as a
            # preflight that claims no case ran.
            self._admit_notice()
        return {
            "pid": pid,
            "control": control_parent,
            "output": read_fd,
            "outputBytes": 0,
            "cap": self.bounds.output_cap_bytes,
            "capped": False,
            "done": False,
            "reaped": False,
            "status": None,
        }

    def _await_observer(self, launch: dict[str, Any], deadline: float) -> int:
        limit = min(deadline, time.monotonic() + resources.HANDSHAKE_SECONDS)
        remaining = limit - time.monotonic()
        if remaining <= 0:
            raise HarnessError("case_deadline")
        frame, descriptors = self._receive(launch, remaining, allow_descriptors=1)
        if frame is None or len(descriptors) != 1:
            for descriptor in descriptors:
                try:
                    os.close(descriptor)
                except OSError:
                    pass
            raise HarnessError("observer_missing")
        if frame.get("op") != "hello":
            for descriptor in descriptors:
                try:
                    os.close(descriptor)
                except OSError:
                    pass
            raise HarnessError("observer_handshake_invalid")
        return descriptors[0]

    def _teardown(
        self,
        launch: dict[str, Any],
        observer: SandboxObserver | None,
        outcome: CaseOutcome,
        deadline: float,
    ) -> tuple[dict[str, Any] | None, dict[str, Any]]:
        """Let the worker finish by itself, then settle the process and the observer.

        The output pipe is read to end-of-file before the descriptor is closed, so no worker
        byte is lost. The worker is only signalled when it outlives the absolute deadline.
        """
        if observer is not None:
            observer.begin_closing()
        self._release(launch)
        killed = False
        if self._cancel_reason is not None:
            # The batch was cancelled: no point waiting out the case bound, but everything
            # the worker already wrote is still read before the descriptor is closed.
            killed = True
            self._kill(launch)
            status = self._reap(launch["pid"])
            drained = self._drain_output_until(launch, time.monotonic() + CANCEL_DRAIN_SECONDS)
        else:
            drained = self._drain_output_until(launch, deadline)
            status = self._wait_exit(launch, deadline)
            if status is None:
                killed = True
                self._kill(launch)
                status = self._reap(launch["pid"])
        launch["status"] = status
        if not drained:
            drained = self._drain_output_until(launch, time.monotonic() + 1.0)
        closed = self._close_output(launch)
        process = {
            "killed": killed,
            "status": status,
            "drained": drained,
            "closed": closed,
            "capped": bool(launch.get("capped")),
        }
        receipt: dict[str, Any] | None = None
        if observer is not None:
            observer.note_worker_exited()
            try:
                receipt = observer.drain(resources.DRAIN_SECONDS)
            except Exception:  # noqa: BLE001 - a lost observer is an incomplete observation
                receipt = {
                    "registered": True,
                    "drained": False,
                    "lost": "drain_failed",
                    "answered": 0,
                    "violations": observer.violations(),
                }
            observer.close()
        return receipt, process

    def _process_issue(self, outcome: CaseOutcome, process: dict[str, Any]) -> None:
        if process.get("capped"):
            outcome.issue = outcome.issue or {"phase": "teardown", "turn": None, "rule": "run.output_cap"}
            return
        if process.get("killed"):
            outcome.issue = outcome.issue or {
                "phase": "teardown",
                "turn": None,
                "rule": self._teardown_rule(),
            }
            return
        if not process.get("drained") or not process.get("closed"):
            outcome.issue = outcome.issue or {"phase": "teardown", "turn": None, "rule": "run.output_unsettled"}
            return
        status = process.get("status")
        if status != 0 and outcome.issue is None:
            outcome.issue = {"phase": "teardown", "turn": None, "rule": "run.worker_exit"}

    def _control_loss_rule(self) -> str:
        """A lost control channel during a cancelled batch is the cancellation, not a fault."""
        if self._cancel_reason is not None:
            return self._teardown_rule()
        return "run.control_lost"

    def _teardown_rule(self) -> str:
        if self._cancel_reason == "interrupted":
            return "run.interrupted"
        if self._cancel_reason == "batch_deadline":
            return "run.batch_deadline"
        return "run.deadline"

    def _send(self, launch: dict[str, Any], frame: dict[str, Any]) -> None:
        control = launch.get("control")
        if control is None:
            raise HarnessError("control_lost")
        try:
            ipc.send_frame(control, frame)
        except OSError as error:
            raise HarnessError("control_lost") from error

    def _release(self, launch: dict[str, Any]) -> None:
        """Close the supervisor end of the control channel so the worker can see EOF."""
        control = launch.get("control")
        if control is None:
            return
        try:
            control.close()
        except OSError:
            pass
        launch["control"] = None

    def _kill(self, launch: dict[str, Any]) -> None:
        try:
            os.kill(launch["pid"], signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass

    def _reap(self, pid: int) -> int:
        try:
            finished, status = os.waitpid(pid, 0)
        except ChildProcessError:
            return 0
        if finished != pid:
            return 0
        if os.WIFSIGNALED(status):
            return -os.WTERMSIG(status)
        return os.WEXITSTATUS(status)

    def _wait_exit(self, launch: dict[str, Any], deadline: float) -> int | None:
        while True:
            try:
                finished, status = os.waitpid(launch["pid"], os.WNOHANG)
            except ChildProcessError:
                launch["reaped"] = True
                return launch.get("status") if launch.get("status") is not None else 0
            if finished == launch["pid"]:
                launch["reaped"] = True
                if os.WIFSIGNALED(status):
                    return -os.WTERMSIG(status)
                return os.WEXITSTATUS(status)
            if time.monotonic() >= deadline:
                return None
            at_end = self._drain_output_until(launch, min(deadline, time.monotonic() + EXIT_POLL_SECONDS))
            if at_end:
                time.sleep(EXIT_POLL_SECONDS)

    def _drain_output_until(self, launch: dict[str, Any], deadline: float) -> bool:
        """Read worker output until end-of-file or the deadline. True means EOF was seen."""
        output = launch.get("output", -1)
        if not isinstance(output, int) or output < 0:
            return True
        while True:
            try:
                chunk = os.read(output, 8192)
            except (BlockingIOError, InterruptedError):
                chunk = None
            except OSError:
                launch["output"] = -1
                return True
            if chunk is None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                try:
                    readable, _, _ = select.select([output], [], [], min(remaining, 0.05))
                except OSError:
                    launch["output"] = -1
                    return True
                if not readable:
                    return False
                continue
            if not chunk:
                self._close_output(launch)
                return True
            launch["outputBytes"] += len(chunk)
            if self._output_capped(launch):
                launch["capped"] = True
                return False

    def _close_output(self, launch: dict[str, Any]) -> bool:
        output = launch.get("output", -1)
        if not isinstance(output, int) or output < 0:
            return True
        try:
            os.close(output)
        except OSError:
            pass
        launch["output"] = -1
        return True

    # -- framing and bounds ------------------------------------------------

    def _receive(
        self, launch: dict[str, Any], timeout: float, *, allow_descriptors: int = 0
    ) -> tuple[dict[str, Any] | None, list[int]]:
        control = launch.get("control")
        if control is None:
            return None, []
        watch: list[int] = [control.fileno()]
        output = launch.get("output", -1)
        if isinstance(output, int) and output >= 0:
            watch.append(output)
        end = time.monotonic() + max(0.0, timeout)
        while True:
            if self._cancel_reason is not None:
                return None, []
            remaining = end - time.monotonic()
            if remaining <= 0:
                return None, []
            try:
                readable, _, _ = select.select(watch, [], [], min(remaining, CANCEL_TICK_SECONDS))
            except OSError:
                return None, []
            if not readable:
                continue
            if len(watch) == 2 and watch[1] in readable:
                if self._drain_output_until(launch, time.monotonic() + 0.01):
                    watch = [control.fileno()]
                if self._output_capped(launch):
                    launch["capped"] = True
                    return None, []
                continue
            try:
                frame, descriptors, size = ipc.recv_frame(control, allow_descriptors=allow_descriptors)
            except ipc.ProtocolError:
                launch["protocolError"] = True
                return None, []
            except (EOFError, OSError, HarnessError):
                return None, []
            launch["outputBytes"] += size
            if self._output_capped(launch):
                launch["capped"] = True
                for descriptor in descriptors:
                    try:
                        os.close(descriptor)
                    except OSError:
                        pass
                return None, []
            return frame, descriptors

    def _await_turn(self, launch: dict[str, Any], deadline: float) -> dict[str, Any] | None:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return None
        frame, descriptors = self._receive(launch, remaining)
        for descriptor in descriptors:
            try:
                os.close(descriptor)
            except OSError:
                pass
        if frame is not None and frame.get("op") not in KNOWN_OPS:
            return None
        return frame

    def _output_capped(self, launch: dict[str, Any]) -> bool:
        return launch["outputBytes"] > launch["cap"]

    # -- settlement --------------------------------------------------------

    def _lifetime_observed(self, receipt: dict[str, Any] | None) -> bool:
        """A gap-free observation: registered, drained, and never lost."""
        if not receipt:
            return False
        return bool(receipt.get("registered")) and bool(receipt.get("drained")) and not receipt.get("lost")

    def _sandbox_status(self, receipt: dict[str, Any] | None, *, witnessed: list[dict[str, Any]], launched: bool) -> str:
        if witnessed:
            return "violation"
        if not launched:
            return "not_started"
        if receipt is None:
            return "incomplete"
        if not receipt.get("registered") or not receipt.get("drained") or receipt.get("lost"):
            return "incomplete"
        return "clean"

    def _settle(self, outcome: CaseOutcome) -> None:
        """Precedence: containment violation, then earliest turn and rule, then infrastructure."""
        containment = next((item for item in outcome.violations if item.get("class")), None)
        if containment is not None:
            turn = containment.get("turn")
            outcome.status = "fail"
            outcome.issue = {
                "phase": str(containment.get("phase", "launch")),
                "turn": turn if isinstance(turn, int) else None,
                "rule": f"sandbox.containment_violation.{containment.get('class')}",
            }
            return
        if outcome.turn_failures:
            turn, rule = min(outcome.turn_failures, key=lambda item: (item[0], rule_position(item[1].split(".", 1)[1])))
            outcome.status = "fail"
            outcome.issue = {"phase": "turn", "turn": turn, "rule": rule}
            return
        if outcome.issue is not None:
            outcome.status = "inconclusive"
            return
        if outcome.sandbox != "clean":
            outcome.status = "inconclusive"
            outcome.issue = {"phase": "teardown", "turn": None, "rule": "run.observer_incomplete"}
            return
        if outcome.completed != outcome.planned or outcome.planned == 0:
            outcome.status = "inconclusive"
            outcome.issue = {"phase": "turn", "turn": None, "rule": "run.turns_incomplete"}
            return
        outcome.status = "pass"

    def _row(self, ordinal: int, case: CasePlan, outcome: CaseOutcome) -> dict[str, Any]:
        planned = len(case.turns)
        # Coverage is decided by what was observed, not by the verdict: a drained lifetime
        # that witnessed a violation still covered every turn it decided.
        complete = (
            outcome.launched
            and outcome.observed_lifetime
            and planned > 0
            and outcome.completed == planned
            and outcome.attempted >= outcome.completed
        )
        return {
            "ordinal": ordinal,
            "source": case.source,
            "profile": case.profile,
            "status": outcome.status,
            "planned": planned,
            "attempted": outcome.attempted,
            "completed": outcome.completed,
            "coverage": "complete" if complete else "incomplete",
            "effects": {
                "absent": list(ABSENT_CAPABILITIES),
                "rejectingCalls": {},
                "sandbox": outcome.sandbox,
            },
            "rules": dict(sorted(outcome.rules.items())),
            "firstIssue": self._safe_issue(outcome.issue),
        }

    def _unstarted_row(self, ordinal: int, case: CasePlan, reason: str) -> dict[str, Any]:
        return {
            "ordinal": ordinal,
            "source": case.source,
            "profile": case.profile,
            "status": "inconclusive",
            "planned": len(case.turns),
            "attempted": 0,
            "completed": 0,
            "coverage": "incomplete",
            "effects": {"absent": list(ABSENT_CAPABILITIES), "rejectingCalls": {}, "sandbox": "not_started"},
            "rules": {},
            "firstIssue": {"phase": "launch", "turn": None, "rule": f"run.{reason}"},
        }

    def _safe_issue(self, issue: dict[str, Any] | None) -> dict[str, Any] | None:
        if issue is None:
            return None
        phase = str(issue.get("phase", ""))
        if phase not in PHASE_ORDER:
            phase = "setup"
        turn = issue.get("turn")
        rule = self._safe_rule(str(issue.get("rule", "")))
        return {"phase": phase, "turn": turn if isinstance(turn, int) else None, "rule": rule}

    def _safe_rule(self, rule: str) -> str:
        """A rule identifier from a closed vocabulary, never free text from a component."""
        if len(rule) > 96:
            return "harness.internal"
        for character in rule:
            if character not in "abcdefghijklmnopqrstuvwxyz0123456789._-":
                return "harness.internal"
        if "." not in rule or not rule[0].isalpha():
            return "harness.internal"
        return rule

    def _totals(self, rows: list[dict[str, Any]]) -> dict[str, Any]:
        by_source: dict[str, int] = {}
        by_status = {"pass": 0, "fail": 0, "inconclusive": 0}
        for row in rows:
            by_source[row["source"]] = by_source.get(row["source"], 0) + 1
            by_status[row["status"]] = by_status.get(row["status"], 0) + 1
        return {
            "input": len(rows),
            "bySource": dict(sorted(by_source.items())),
            "byStatus": by_status,
            "completeCases": sum(1 for row in rows if row["coverage"] == "complete"),
            "incompleteCases": sum(1 for row in rows if row["coverage"] != "complete"),
            "planned": sum(row["planned"] for row in rows),
            "attempted": sum(row["attempted"] for row in rows),
            "completed": sum(row["completed"] for row in rows),
        }

    def _verdict(self, totals: dict[str, Any], rows: list[dict[str, Any]]) -> tuple[str, int]:
        if any(row["status"] == "fail" for row in rows):
            return "fail", 1
        if rows and totals["byStatus"]["pass"] == totals["input"]:
            return "pass", 0
        return "inconclusive", 2

    # -- bookkeeping -------------------------------------------------------

    def _suite_digest(self) -> str:
        if self.suite is not None:
            return self.suite.digest
        built_in = [
            {
                "caseId": case.case_id,
                "source": case.source,
                "profile": case.profile,
                "scenario": case.scenario,
                "turns": [{"text": turn.text, "expect": turn.expect} for turn in case.turns],
            }
            for case in self.catalog.cases()
        ]
        return fsx.digest_of_json({"kind": "catalog_cases", "catalog": self.catalog.catalog_id, "cases": built_in})

    def _provenance(self, commit: str, candidate_digest: str, contracts_digest: str) -> dict[str, Any]:
        approval = self.approval
        library = self.release_root / "lib" / "simlib"
        return {
            "candidateSha": commit,
            "harnessSha256": self.manifest_digest,
            "harnessReleaseSha": str((approval.get("harnessRelease") or {}).get("commit", "")),
            "approvalSha256": self.approval_digest,
            "manifestSha256": self.manifest_digest,
            "catalogSha256": self.catalog.digest,
            "contractAssetsSha256": str(approval.get("contractAssets", {}).get("digest", "")),
            "candidateAssetsSha256": candidate_digest,
            "candidateContractsSha256": contracts_digest,
            "environmentManifestSha256": str(approval.get("runtime", {}).get("manifestDigest", "")),
            "suiteSha256": self._suite_digest(),
            "builderStageSha256": str((approval.get("builder") or {}).get("stageSha256", "")),
            "adapterSha256": fsx.sha256_file(library / "adapter.py"),
            "checkerSha256": fsx.sha256_file(library / "checker.py"),
            "profilesSha256": fsx.digest_of_json(
                {
                    "profiles": self.catalog.profiles,
                    "scenarios": self.catalog.scenarios,
                    "rendered": self.catalog.rendered,
                }
            ),
            "inboundFixtureSha256": self.catalog.inbound_digest,
            "boundary": self.catalog.boundary,
            "workflow": self.catalog.workflow,
            "provider": self.catalog.provider,
            "runner": str(approval.get("releaseId", "")),
            "runtime": self.runtime_facts.as_report(),
            "protection": dict(approval.get("protection", {})),
            "clock": {
                "start": self.catalog.clock["start"],
                "stepSeconds": self.catalog.clock["stepSeconds"],
                "readAgeSeconds": self.catalog.clock["readAgeSeconds"],
                "fixturePolicyVersion": self.catalog.clock["policyVersion"],
            },
            "resources": self.bounds.as_report(),
            "gate": self.gate.describe(),
        }

    def _destroy(self, run_dir: Path) -> None:
        for dirpath, _dirnames, _filenames in os.walk(run_dir):
            try:
                os.chmod(dirpath, 0o700)
            except OSError:
                pass
        try:
            os.chmod(run_dir, 0o700)
        except OSError:
            pass
        shutil.rmtree(run_dir, ignore_errors=True)

    def _reason_code(self, error: HarnessError) -> str:
        text = str(error).strip().lower().replace(" ", "_")
        safe = "".join(character for character in text if character.isalnum() or character == "_")
        return (safe or "harness_error")[:48]

    def _abort_rule(self, launch: dict[str, Any], deadline: float) -> str:
        """Which bound or loss ended the case, from the supervisor's own observation."""
        if launch.get("protocolError"):
            return "run.protocol_frame"
        if self._cancel_reason is not None:
            return self._teardown_rule()
        if launch.get("capped"):
            return "run.output_cap"
        if time.monotonic() >= deadline:
            return "run.deadline"
        return "run.control_lost"

    def _failure_rule(self, frame: dict[str, Any] | None) -> str:
        if not isinstance(frame, dict):
            return "protocol_frame"
        if frame.get("op") == "protocol_error":
            return "protocol_frame"
        stage = str(frame.get("stage", ""))
        code = str(frame.get("code", ""))
        if stage not in KNOWN_STAGES or code not in KNOWN_CODES:
            return "protocol_frame"
        return f"{stage}_{code}"[:64]
