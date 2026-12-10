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

Because a pass depends on that observation, one stop contract applies to every admitted case,
ordinary or seamed. A single predicate answers "has this case stopped?" from a witnessed
denial, a lost observation, a real signal or the expiry of the case deadline, and it is
consulted when a launch is registered, on every bounded send, in every wait on the control
channel or the output pipe, immediately before a turn is released or a `proceed` is sent, and
for the whole of the live shutdown. Once it answers, no further work is released for that
case: it is killed, reaped with a non-blocking wait inside a short bound, and drained in a
cleanup phase that no longer returns early because of the stop, so no byte a dying worker
wrote is discarded. The observation is checked again at the entrance to shutdown, before a
normal exit can mask it. A denial already witnessed outranks any later loss of evidence and
is never replaced by a later, emptier receipt; a loss with no witnessed failure settles
inconclusive.

The channel is the typed protocol in `protocol.py`: same-turn readiness, an explicit
`proceed`, then exactly one terminal frame attributed to that turn. A frame that does not
match the active turn - or an observation that could not be transferred - never becomes a
candidate verdict. Termination is recorded from why the run stopped, never from how many
rows happened to settle.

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

from . import fsx, gitstage, ipc, protocol, resources
from .catalog import CasePlan
from .checker import Checker, first_failing, rule_position
from .fsx import HarnessError
from .observer import SandboxObserver
from .protocol import Aborted, Failure, Result, Unavailable, Violation

ABSENT_CAPABILITIES = ["send", "dispatch", "execute", "lookup"]
SANDBOX_USERBASE = "/no-user-site"
PHASE_ORDER = {phase: index for index, phase in enumerate(("setup", "launch", "input", "turn", "teardown"))}
EXIT_POLL_SECONDS = 0.01
SCHEDULER_TICK_SECONDS = 0.02
THREAD_JOIN_SECONDS = 30.0
#: How long a blocked wait re-checks the cancellation marker, so a real signal is noticed
#: promptly instead of after the case's full deadline.
CANCEL_TICK_SECONDS = 0.05
#: Output read after a kill, so nothing a dying worker wrote is discarded.
CANCEL_DRAIN_SECONDS = 5.0
#: How long the early-denial seam leaves the pre-turn race window open. An ordinary run gets
#: no extra grace at all: it consults the same predicate and releases turn 1 at once.
EARLY_VIOLATION_SECONDS = 0.3
#: How long one frame may take to leave the supervisor before the channel counts as lost.
SEND_SECONDS = 1.0
#: How long a killed worker may take to be reaped before the supervisor stops waiting for it.
REAP_SECONDS = 1.0
#: The final read of a stopped worker's output, once the stop contract no longer applies.
CLEANUP_DRAIN_SECONDS = 1.0
#: How one case accounts for its worker's output pipe. The state is set once and is sticky:
#: a confirmed end-of-file, a hard read or select fault, and a descriptor that was disposed
#: without either are three different things, and only the first is a settled account of
#: what the worker wrote. A quiet poll or a bounded timeout is none of them - the pipe stays
#: open and a later read may still reach a confirmed end-of-file.
OUTPUT_OPEN = "open"
OUTPUT_EOF = "eof"
OUTPUT_FAULT = "fault"
OUTPUT_CLOSED = "closed"
OUTPUT_STATES = frozenset({OUTPUT_OPEN, OUTPUT_EOF, OUTPUT_FAULT, OUTPUT_CLOSED})
#: How the stop contract names what it saw. A denial settles the case as a failure; a loss of
#: observation settles it inconclusive unless a denial was already witnessed; a signal or an
#: expired deadline ends the release of any further work.
HALT_DENIED = "denied"
HALT_OBSERVER_LOST = "observer_lost"
HALT_SIGNALLED = "signalled"
HALT_DEADLINE = "deadline"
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


@dataclass(frozen=True)
class CaseBinding:
    """The independently validated case context a turn's documents are bound to.

    It is taken from the approved profile the supervisor validated before the candidate ran,
    never from a returned document. An incomplete profile yields empty fields, which fail the
    binding rules closed instead of raising inside the scorer. The confirmer's role is absent
    on purpose: the checker pins that literal itself, so no profile value can widen it.
    """

    actor_id: str = ""
    case_id: str = ""
    company_id: str = ""


def case_binding(profile: dict[str, Any]) -> CaseBinding:
    actor = profile.get("actor") if isinstance(profile.get("actor"), dict) else {}
    case = profile.get("case") if isinstance(profile.get("case"), dict) else {}
    return CaseBinding(
        actor_id=str(actor.get("actorId") or ""),
        case_id=str(case.get("caseId") or ""),
        company_id=str(case.get("companyId") or ""),
    )


def candidate_stage_allocation(
    approval: dict[str, Any], commit: str
) -> tuple[list[str], dict[str, tuple[str, str]]]:
    """The literal candidate paths to stage for this commit, and the facts pinned to them.

    The baseline allowlist the approval records is always staged exactly as it stands. The
    closed allocation the installed approval may carry adds its two literal module paths - and
    their mode and object ids, which `gitstage.stage_tree` checks against the commit's own tree
    entries before it copies anything - only when the resolved candidate commit is the exact
    commit the approval names. Every other candidate stages the baseline list alone, so an
    allocation can never widen a run it does not name. A record that is not the approved shape
    raises here, before staging starts.
    """
    allow = approval["candidateAllowlist"]
    paths = list(allow["candidatePaths"])
    if "candidateAllocation" not in approval:
        return paths, {}
    allocation = gitstage.candidate_allocation(approval["candidateAllocation"])
    if allocation is None:
        raise HarnessError("the installed candidate allocation must be a record")
    if allocation.commit != commit:
        return paths, {}
    return paths + list(allocation.paths), dict(allocation.expected)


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
        if gate.mode == "batch":
            self.bounds = self.bounds.with_batch_seconds(resources.GATE_BATCH_SECONDS)
        self._lock = threading.Lock()
        self._cancel_reason: str | None = None
        self._signalled: int | None = None
        self._outcomes: dict[int, CaseOutcome] = {}
        #: The record-level observation, when one is attached outside a launch record. Each
        #: case's launch record names its own observer once the handshake has completed, and
        #: that is what the stop predicate reads first.
        self.observer: Any = None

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
        # records the request; the stop predicate latches it and each case thread reaps its
        # own worker.
        self._signalled = signum

    def _execute(self, run_dir: Path) -> dict[str, Any]:
        started = time.monotonic()
        # One monotonic deadline and one cancellation marker for everything this run does,
        # staging included: resolve, both staged groups and the scheduler share them, so a
        # slow read or a real signal cannot leave the operator waiting past the bound.
        batch_deadline = started + self.bounds.batch_seconds
        git = gitstage.TrustedGit(
            self.approval["runtime"]["git"]["path"],
            self.repository,
            home=fsx.ensure_private_dir(run_dir / "git-home"),
            deadline=batch_deadline,
            cancelled=self._stop_requested,
        )
        commit = git.resolve_commit(self.candidate)
        allow = self.approval["candidateAllowlist"]
        candidate_paths, candidate_expected = candidate_stage_allocation(self.approval, commit)
        candidate_tree = gitstage.stage_tree(
            git=git,
            commit=commit,
            paths=candidate_paths,
            strip_prefix=str(allow["candidatePrefix"]),
            destination=run_dir / "candidate",
            expected=candidate_expected,
        )
        contracts_tree = gitstage.stage_tree(
            git=git,
            commit=commit,
            paths=list(allow["contractPaths"]),
            strip_prefix=str(allow["contractsPrefix"]),
            destination=run_dir / "contracts",
        )
        cases = tuple(self.suite.cases) if self.suite is not None else self.catalog.cases()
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
        provenance = self._provenance(commit, candidate_tree.digest, contracts_tree.digest)
        totals = self._totals(rows)
        status, exit_code = self._verdict(totals, rows)
        report = {
            "schemaVersion": 1,
            "kind": "run",
            "scope": "fixture_only",
            "termination": self._termination(),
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
            # Prune what has already settled before reading any stop marker: a signal that
            # arrives once the last case is done is not an interruption of this run, and a
            # dead thread must not keep a completed batch looking active.
            for ordinal in [item for item, thread in threads.items() if not thread.is_alive()]:
                threads.pop(ordinal)
            if not threads and not pending:
                break
            if self._signalled is not None and self._cancel_reason is None:
                self._cancel("interrupted")
            if interrupt_at is not None and time.monotonic() >= interrupt_at and self._cancel_reason is None:
                self._cancel("interrupted")
            # The deadline bounds the whole wave, so it is still acted on when every admitted
            # ordinal has been started and the queue is empty but threads are running.
            if self._cancel_reason is None and time.monotonic() >= batch_deadline:
                self._cancel("batch_deadline")
            if self._cancel_reason is None:
                while pending and len(threads) < self.bounds.jobs:
                    ordinal = pending.pop(0)
                    thread = threading.Thread(
                        target=self._case_thread,
                        args=(ordinal, cases[ordinal - 1], run_dir, candidate_root, contracts_root, batch_deadline),
                        name=f"sim-case-{ordinal}",
                        daemon=True,
                    )
                    threads[ordinal] = thread
                    thread.start()
            if not threads:
                # Cancelled with work still queued: nothing more is admitted, so the rows
                # left behind report why they never started.
                break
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
        # The row is created here and handed to the case, so a genuine internal fault cannot
        # discard what the case had already decided: the counters, the rules it recorded, the
        # containment evidence, the teardown it observed and the sandbox status are the
        # case's, not the frame's that reported them. Only a case that never started has an
        # empty row, and that is because it never had anything to keep.
        outcome = CaseOutcome(planned=len(case.turns))
        try:
            self._run_case(
                outcome=outcome,
                ordinal=ordinal,
                case=case,
                run_dir=run_dir,
                candidate_root=candidate_root,
                contracts_root=contracts_root,
                batch_deadline=batch_deadline,
            )
        except BaseException:  # noqa: BLE001 - an internal fault is an inconclusive row, never a pass
            outcome.issue = outcome.issue or {"phase": "launch", "turn": None, "rule": "harness.internal"}
            # Settlement keeps its fixed precedence over the same record, so a proven
            # containment violation or an earlier decided turn failure still outranks the
            # fault instead of being reset with it.
            self._settle(outcome)
        with self._lock:
            self._outcomes[ordinal] = outcome

    def _stop_requested(self) -> bool:
        """Whether staging has to stop as well: a real signal or an already-decided cancel."""
        return self._signalled is not None or self._cancel_reason is not None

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
        """Record why the run stops. Ending the workers is each case thread's own work.

        Every case thread asks the one stop predicate in each wait, send and drain, and its
        own teardown kills and reaps its worker from that answer, so latching the reason here
        is all a run-wide cancellation has to do. Nothing signals a pid from here: a worker
        reaped by its own case may already have had that number handed to another process.
        """
        with self._lock:
            if self._cancel_reason is None:
                self._cancel_reason = reason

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
        outcome: CaseOutcome,
        ordinal: int,
        case: CasePlan,
        run_dir: Path,
        candidate_root: Path,
        contracts_root: Path,
        batch_deadline: float,
    ) -> CaseOutcome:
        """Fill in one case's row. The caller owns the record, so it survives a late fault."""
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
                config_path=config_path,
                candidate_root=candidate_root,
                contracts_root=contracts_root,
            )
            launch["deadline"] = deadline
            outcome.launched = True
            # Registering the launch is the first stop check: a case admitted into a run that
            # has already stopped releases nothing and is killed, reaped and drained below.
            if self._stop_state(launch, deadline) is None:
                observer = self._serve_case(launch, ordinal, case, profile, outcome, deadline)
        except HarnessError as error:
            if self._cancel_reason is not None:
                # The run was cancelled while this case was still starting: the honest
                # reason is the cancellation, not the handshake it interrupted.
                rule = self._teardown_rule()
            elif launch is not None and launch.get("halt"):
                # A refused send into a case the stop predicate has already ended is the
                # stop, not a channel fault.
                rule = self._halt_rule(launch.get("halt"))
            else:
                rule = f"run.{self._reason_code(error)}"
            outcome.issue = outcome.issue or {"phase": "launch", "turn": None, "rule": rule}
        except Exception:  # noqa: BLE001 - an internal fault is an inconclusive row, never a pass
            # A genuine exception from anywhere else inside the admitted case - the input
            # boundary, the checker, the serve phase - is bounded here instead of unwinding
            # past the teardown. The receipt, the process accounting and the witnessed
            # evidence are reported for this same record, and settlement keeps its fixed
            # precedence over it, so a decided turn or a witnessed denial still outranks the
            # fault. A `BaseException` is not caught: only ordinary lifecycle faults are.
            outcome.issue = outcome.issue or {"phase": "launch", "turn": None, "rule": "harness.internal"}
        finally:
            if launch is not None:
                attached = observer if observer is not None else launch.get("observer")
                try:
                    receipt, process = self._teardown(launch, attached, outcome, deadline)
                except Exception:  # noqa: BLE001 - a failed teardown is incomplete, not a lost case
                    # A teardown that faults has still not erased anything the case already
                    # established: the witnessed evidence copied onto the launch record and
                    # every decided turn stay in this record. No receipt and no process
                    # accounting is reported, so the sandbox status stays incomplete rather
                    # than claiming an end-of-file or a clean lifetime that was never seen.
                    outcome.issue = outcome.issue or {
                        "phase": "teardown",
                        "turn": None,
                        "rule": "harness.internal",
                    }
                    receipt, process = None, {}

        # The launch record is the earlier snapshot, so a denial seen while the case was
        # running survives - and outranks - a later teardown that returns an emptier receipt.
        witnessed = list((launch or {}).get("witnessed") or [])
        if not witnessed:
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

    def _launch_observer(self, launch: dict[str, Any]) -> Any:
        """The observation this case is registered against, if one has been attached yet."""
        observer = launch.get("observer")
        return self.observer if observer is None else observer

    def _record_witnessed(self, launch: dict[str, Any], observer: Any) -> None:
        """Keep the first denial this case witnessed; a later, emptier list cannot erase it."""
        witnessed = observer.violations()
        if witnessed:
            launch["witnessed"] = witnessed

    def _serve_case(
        self,
        launch: dict[str, Any],
        ordinal: int,
        case: CasePlan,
        profile: dict[str, Any],
        outcome: CaseOutcome,
        deadline: float,
    ) -> SandboxObserver:
        """Arm the observation, run the launch phase and the turns, then the teardown reply."""
        listener = self._await_observer(launch, deadline)
        observer = SandboxObserver(listener)
        try:
            observer.verify_and_start()
        except BaseException:
            # The observation never armed. The record still names it, so teardown reports an
            # incomplete observation instead of pretending none was attempted.
            launch["observer"] = observer
            raise
        # From here every wait consults this observation, including the launch phase.
        launch["observer"] = observer
        observer.set_phase("launch")
        self._send(launch, protocol.observer_ready())
        kind, detail = self._await_launch(launch, deadline)
        if kind == "unusable":
            outcome.issue = outcome.issue or {
                "phase": "launch",
                "turn": None,
                "rule": self._abort_rule(launch, deadline),
            }
            return observer
        if kind == "failure":
            outcome.issue = outcome.issue or {
                "phase": "launch",
                "turn": None,
                "rule": f"run.{self._failure_rule(detail)}",
            }
            return observer
        if self._wait_halt(launch, outcome, grace=self._pre_turn_grace(), turn=None):
            # Nothing at all is released into a case that is already denied or whose
            # observation is already gone; the teardown below still drains it.
            return observer
        self._turns(launch, observer, ordinal, case, profile, outcome, deadline)
        if outcome.issue is None and not outcome.turn_failures and launch.get("halt") is None:
            self._finish(launch, observer, outcome, deadline)
        return observer

    def _pre_turn_grace(self) -> float:
        """The early-denial seam's race window. An ordinary run releases turn 1 at once."""
        return EARLY_VIOLATION_SECONDS if self.gate.mode in EARLY_CASE_MODES else 0.0

    def _check_halt(self, launch: dict[str, Any]) -> str | None:
        """Whether this case has to stop releasing work, from evidence the supervisor holds.

        The observer records asynchronously, so this is asked at launch, in every wait and
        immediately before a turn is released or `proceed` is sent. Denial evidence is copied
        onto the launch record the moment it is seen, so it survives a teardown that later
        loses its receipt, and it keeps precedence over a later loss of observation.
        """
        recorded = launch.get("halt")
        if recorded:
            return str(recorded)
        observer = self._launch_observer(launch)
        if observer is None:
            return None
        if observer.violations():
            launch["halt"] = HALT_DENIED
            self._record_witnessed(launch, observer)
            return HALT_DENIED
        if observer.lost() is not None:
            launch["halt"] = HALT_OBSERVER_LOST
            return HALT_OBSERVER_LOST
        return None

    def _stop_state(self, launch: dict[str, Any], deadline: float | None) -> str | None:
        """The one stop predicate: denial, lost observation, signal or expired deadline.

        Every wait, every send and every release asks this instead of inventing its own
        condition, so an ordinary case and a seamed one cannot disagree about when work stops.
        `deadline` is `None` where only the observation and the signal matter.
        """
        if self._signalled is not None and self._cancel_reason is None:
            # An active predicate that consumes a real signal records the interruption at
            # once, so the reason survives a last case that settles before the scheduler's
            # next tick. A signal nobody is still waiting on never reaches this line.
            self._cancel("interrupted")
        halt = self._check_halt(launch)
        if halt is not None:
            return halt
        if self._signalled is not None or self._cancel_reason is not None:
            return HALT_SIGNALLED
        if deadline is not None and time.monotonic() >= deadline:
            return HALT_DEADLINE
        return None

    def _wait_halt(
        self,
        launch: dict[str, Any],
        outcome: CaseOutcome,
        *,
        grace: float,
        turn: int | None,
    ) -> bool:
        """Wait the short grace window for a stop, then record what it means for the row."""
        end = time.monotonic() + max(0.0, grace)
        while True:
            halt = self._stop_state(launch, None)
            if halt is not None:
                if halt == HALT_OBSERVER_LOST:
                    outcome.issue = outcome.issue or {
                        "phase": "turn" if isinstance(turn, int) else "launch",
                        "turn": turn,
                        "rule": "run.observer_lost",
                    }
                return True
            if time.monotonic() >= end:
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
        binding = case_binding(profile)
        for turn, plan in enumerate(case.turns, start=1):
            if self._wait_halt(launch, outcome, grace=0.0, turn=turn):
                return
            observer.set_phase("turn", turn)
            requested_at = self.catalog.turn_timestamp(turn)
            inbound = plan.inbound if isinstance(plan.inbound, dict) else {}
            try:
                self._send(launch, protocol.turn(turn, inbound))
            except HarnessError:
                # A refused release stays attributed to the turn it was refused for.
                outcome.issue = outcome.issue or {
                    "phase": "turn",
                    "turn": turn,
                    "rule": self._control_loss_rule(launch),
                }
                return
            outcome.attempted = turn
            frame = self._await_frame(launch, deadline)
            if frame is None:
                outcome.issue = outcome.issue or {"phase": "turn", "turn": turn, "rule": self._abort_rule(launch, deadline)}
                return
            ready = protocol.parse_ready(frame, turn)
            if ready is None:
                # Before readiness there is exactly one alternative a worker may report: this
                # turn's request could not be built. That is the input boundary, not the
                # transport, so it is named as the input phase - and the turn stays attempted,
                # undecided and unscored, with no input rule, result or verdict derived from
                # it. Any other frame here is still a protocol fault.
                if protocol.parse_input_not_built(frame, turn) is not None:
                    outcome.issue = outcome.issue or {
                        "phase": "input",
                        "turn": turn,
                        "rule": "run.input_request_not_built",
                    }
                    return
                # A missing, stale or half-built handshake decides nothing about the
                # candidate: no input rule, no result and no contract verdict from it.
                outcome.issue = outcome.issue or {"phase": "turn", "turn": turn, "rule": "run.protocol_frame"}
                return
            input_rules = self.checker.validate_inputs(
                profile=profile,
                plan_text=plan.text,
                turn=turn,
                ordinal=ordinal,
                inbound=inbound,
                echoed=ready.inbound,
                request=ready.request,
            )
            outcome.rules.update({f"turn{turn}.{key}": value for key, value in input_rules.items()})
            failing = first_failing(input_rules)
            if failing is not None:
                outcome.issue = outcome.issue or {"phase": "input", "turn": turn, "rule": failing}
                # The refusal is the decision; a lost channel on the way out changes nothing
                # about the input rule already recorded, so it is not turned into a second one.
                self._refuse(launch, protocol.abort())
                return
            if self._wait_halt(launch, outcome, grace=0.0, turn=turn):
                # No `proceed` is sent into a case that is already denied or unobserved.
                return
            try:
                self._send(launch, protocol.proceed(turn))
            except HarnessError:
                outcome.issue = outcome.issue or {
                    "phase": "turn",
                    "turn": turn,
                    "rule": self._control_loss_rule(launch),
                }
                return
            frame = self._await_frame(launch, deadline)
            if frame is None:
                outcome.issue = outcome.issue or {
                    "phase": "turn",
                    "turn": turn,
                    "rule": self._abort_rule(launch, deadline),
                }
                return
            terminal = protocol.parse_terminal(frame, turn)
            if terminal is None:
                # Out of order, malformed, or about another turn: protocol-inconclusive, and
                # never scored as if the observation had been empty.
                outcome.issue = outcome.issue or {"phase": "turn", "turn": turn, "rule": "run.protocol_frame"}
                return
            if isinstance(terminal, Result):
                try:
                    # The score is committed only once it is complete. A fault part-way
                    # through leaves the rules already recorded, the case state, the counters
                    # and this turn's completion exactly as they were, so no uncommitted
                    # score or state is ever read as evidence.
                    rules, scored_state = self.checker.score(
                        expectation=self.catalog.expectation(plan.expect),
                        observation=terminal.observation,
                        state=state,
                        requested_at=requested_at,
                        actor_id=binding.actor_id,
                        case_id=binding.case_id,
                        company_id=binding.company_id,
                        plan_text=plan.text,
                        interpreted=terminal.interpreted,
                        interpret_calls=terminal.interpret_calls,
                    )
                except Exception:  # noqa: BLE001 - an internal fault is inconclusive, never a verdict
                    # An unanticipated scorer fault decides nothing about the candidate: the
                    # turn stays attempted and undecided, everything already settled stands,
                    # and the case is bounded to an inconclusive row.
                    outcome.issue = outcome.issue or {
                        "phase": "turn",
                        "turn": turn,
                        "rule": "run.scorer_internal",
                    }
                    return
                outcome.rules.update({f"turn{turn}.{key}": value for key, value in rules.items()})
                state = scored_state
                outcome.completed = turn
                failing = first_failing(rules)
                if failing is not None:
                    outcome.turn_failures.append((turn, f"expectation.{failing}"))
                    return
            elif isinstance(terminal, Violation):
                # An approved builder raised after the input boundary was independently
                # checked: that is a candidate output-contract failure, recorded as a known
                # turn failure so no later teardown can displace it.
                safe = terminal.schema if terminal.schema in protocol.OUTPUT_SCHEMAS else "unexpected-output"
                outcome.turn_failures.append((turn, f"candidate.output-contract.{safe}"))
                outcome.completed = turn
                return
            elif isinstance(terminal, Unavailable):
                # The evidence did not fit the transfer bound. The turn stays attempted and
                # undecided, and the row is inconclusive - never counted as completed or failed.
                outcome.issue = outcome.issue or {
                    "phase": "turn",
                    "turn": turn,
                    "rule": "run.observation_unavailable",
                }
                return
            elif isinstance(terminal, Aborted):
                outcome.issue = outcome.issue or {"phase": "turn", "turn": turn, "rule": "run.protocol_frame"}
                return
            else:
                outcome.issue = outcome.issue or {
                    "phase": "turn",
                    "turn": turn,
                    "rule": f"run.{self._failure_rule(terminal)}",
                }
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
            self._send(launch, protocol.finish())
        except HarnessError:
            outcome.issue = outcome.issue or {
                "phase": "teardown",
                "turn": None,
                "rule": self._control_loss_rule(launch),
            }
            return
        frame = self._await_frame(launch, deadline)
        if frame is None or not protocol.parse_done(frame):
            # A missing shutdown reply is named by what this case already knows - a known
            # stop, an exhausted bound or the output cap - and by nothing invented.
            outcome.issue = outcome.issue or {
                "phase": "teardown",
                "turn": None,
                "rule": self._shutdown_rule(launch, deadline),
            }
            return
        launch["done"] = True

    # -- launch, observation, teardown -------------------------------------

    def _launch(
        self,
        *,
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
        if self._admit_notice is not None:
            # From here a case exists, so a later failure can never be reported as a
            # preflight that claims no case ran.
            self._admit_notice()
        return {
            "pid": pid,
            "control": control_parent,
            "output": read_fd,
            "outputState": OUTPUT_OPEN,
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
        if not protocol.parse_hello(frame):
            for descriptor in descriptors:
                try:
                    os.close(descriptor)
                except OSError:
                    pass
            raise HarnessError("observer_handshake_invalid")
        return descriptors[0]

    def _await_launch(self, launch: dict[str, Any], deadline: float) -> tuple[str, Any]:
        """The launch-phase answer: `ready`, a bounded failure, or nothing usable.

        No turn has been released yet, so a frame that names one is out of sequence and is
        reported as a protocol fault rather than as a setup verdict. `ready` and a launch
        failure are the only two frames this phase can mean.
        """
        frame = self._await_frame(launch, deadline)
        if frame is None:
            return ("unusable", None)
        return protocol.parse_launch_frame(frame)

    def _teardown(
        self,
        launch: dict[str, Any],
        observer: SandboxObserver | None,
        outcome: CaseOutcome,
        deadline: float,
    ) -> tuple[dict[str, Any] | None, dict[str, Any]]:
        """Let the worker finish by itself, then settle the process and the observer.

        The stop predicate is asked once more on the way in, so a denial or a lost observation
        that arrived while the last turn was in flight is never masked by a normal exit. The
        output pipe is read to end-of-file before the descriptor is closed, so no worker byte
        is lost. A worker that outlives its deadline, or whose case can no longer be judged, is
        killed, reaped with a non-blocking wait and drained inside the same bound; that cleanup
        drain is exempt from the stop that caused it, so a dying worker's last bytes still
        arrive. Whatever the observer already recorded is copied off it before the drain, so
        the evidence outlives a receipt that never arrives.
        """
        if observer is not None:
            observer.begin_closing()
            self._record_witnessed(launch, observer)
        killed = False
        # The observation is checked at the entrance to shutdown, before a normal exit can
        # mask a denial or a lost observer that arrived while the last turn was in flight.
        if self._stop_state(launch, deadline) is not None:
            # The batch was cancelled, the bound is spent, or this case can no longer be
            # judged: no point waiting it out, but everything the worker already wrote is
            # still read before the descriptor is closed.
            killed = True
            self._kill(launch)
            self._release(launch)
            status = self._reap(launch["pid"])
            launch["cleanup"] = True
            drained = self._drain_output_until(launch, time.monotonic() + CANCEL_DRAIN_SECONDS)
        else:
            self._release(launch)
            drained = self._drain_output_until(launch, deadline)
            status = self._wait_exit(launch, deadline)
            if status is None:
                # Only a worker that never exited on its own is killed. A confirmed natural
                # exit is never turned into a kill.
                killed = True
                self._kill(launch)
                status = self._reap(launch["pid"])
            if not drained:
                # A drain still pending after a confirmed natural exit gets the bounded
                # cleanup read alone: no kill, no invented deadline, and the row stays
                # output_unsettled if that read cannot reach end-of-file.
                launch["cleanup"] = True
                drained = self._drain_output_until(launch, time.monotonic() + CANCEL_DRAIN_SECONDS)
        launch["status"] = status
        if not drained:
            # The last resort read: the stop contract is dormant here, so a bounded cleanup
            # drain still collects whatever the dying worker wrote.
            launch["cleanup"] = True
            drained = self._drain_output_until(launch, time.monotonic() + CLEANUP_DRAIN_SECONDS)
        if self._output_state(launch) == OUTPUT_FAULT:
            # A latched read or select fault is a hard fault, not a quiet pipe: no later
            # bounded read may report this case's output as settled, and repeating the cleanup
            # cannot erase the fault or invent an end-of-file. Only a confirmed end-of-file -
            # including one a late cleanup drain finally reached - settles the accounting. The
            # descriptor is still disposed below: a fault settles the drain, not the teardown.
            drained = False
        # Two separate facts, reported separately: what the drain established about the pipe,
        # and what this supervisor did with the descriptor it owned. A fault is therefore a
        # disposed descriptor with an unsettled drain, not one verdict standing in for both.
        closed = self._close_output(launch)
        process = {
            "killed": killed,
            "status": status,
            "drained": drained,
            "closed": closed,
            "accounting": self._output_state(launch),
            "capped": bool(launch.get("capped")),
            "halt": launch.get("halt"),
        }
        receipt: dict[str, Any] | None = None
        if observer is not None:
            # Late records are still evidence: take them before the loop is asked to drain.
            # A first denial is never replaced by an emptier list gathered later.
            self._record_witnessed(launch, observer)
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
            # Why it had to be killed, from the case's own record: a denial or a lost
            # observation is not the same thing as an exhausted deadline.
            outcome.issue = outcome.issue or {
                "phase": "teardown",
                "turn": None,
                "rule": self._halt_rule(process.get("halt")),
            }
            return
        if not process.get("drained") or not process.get("closed"):
            outcome.issue = outcome.issue or {"phase": "teardown", "turn": None, "rule": "run.output_unsettled"}
            return
        status = process.get("status")
        if status != 0 and outcome.issue is None:
            outcome.issue = {"phase": "teardown", "turn": None, "rule": "run.worker_exit"}

    def _control_loss_rule(self, launch: dict[str, Any]) -> str:
        """A failed or refused channel, named by what this case already knows about itself.

        A send refused into a stopped case is the stop; a batch cancellation is the
        cancellation; a refusal on a spent case bound is that bound; anything else really is
        a lost channel.
        """
        if self._cancel_reason is not None:
            return self._teardown_rule()
        if launch.get("halt"):
            return self._halt_rule(launch.get("halt"))
        deadline = launch.get("deadline")
        if deadline is not None and time.monotonic() >= deadline:
            return "run.deadline"
        return "run.control_lost"

    def _shutdown_rule(self, launch: dict[str, Any], deadline: float) -> str:
        """Why the shutdown reply never arrived, from this case's own record."""
        if launch.get("protocolError"):
            return "run.protocol_frame"
        if self._cancel_reason is not None:
            return self._teardown_rule()
        if launch.get("halt"):
            return self._halt_rule(launch.get("halt"))
        if launch.get("capped"):
            return "run.output_cap"
        if time.monotonic() >= deadline:
            return "run.deadline"
        return "run.teardown_incomplete"

    def _teardown_rule(self) -> str:
        if self._cancel_reason == "interrupted":
            return "run.interrupted"
        if self._cancel_reason == "batch_deadline":
            return "run.batch_deadline"
        return "run.deadline"

    def _halt_rule(self, halt: Any) -> str:
        """Why this case had to be killed, from its own record rather than the calendar."""
        if self._cancel_reason is not None:
            return self._teardown_rule()
        if halt == HALT_DENIED:
            return "run.denied"
        if halt == HALT_OBSERVER_LOST:
            return "run.observer_lost"
        return self._teardown_rule()

    def _send(self, launch: dict[str, Any], frame: dict[str, Any]) -> None:
        """One frame, sent bounded and without ever blocking the case thread.

        Nothing is written into a case the stop predicate has already ended, and a channel
        that cannot take the frame inside the send bound is a lost channel, not a reason to
        wait: the case is killed and drained instead of stalling on the peer.
        """
        control = launch.get("control")
        if control is None:
            raise HarnessError("control_lost")
        # The case's own absolute deadline, never a fresh one: a frame is not released into a
        # case whose bound is already spent, and the bounded wait below is rechecked on it.
        deadline = launch.get("deadline")
        if self._stop_state(launch, deadline) is not None:
            raise HarnessError("control_refused")
        end = time.monotonic() + SEND_SECONDS
        previous = True
        try:
            previous = control.getblocking()
            control.setblocking(False)
            while True:
                try:
                    ipc.send_frame(control, frame)
                    return
                except BlockingIOError:
                    if self._stop_state(launch, deadline) is not None or time.monotonic() >= end:
                        raise HarnessError("control_refused")
                    try:
                        wait = min(CANCEL_TICK_SECONDS, max(0.0, end - time.monotonic()))
                        select.select([], [control], [], wait)
                    except OSError as error:
                        raise HarnessError("control_lost") from error
                    # Rechecked after the non-blocking wait, so nothing is written on a stop
                    # or a spent deadline that arrived while the channel was full.
                    if self._stop_state(launch, deadline) is not None or time.monotonic() >= end:
                        raise HarnessError("control_refused")
        except (OSError, ipc.ProtocolError) as error:
            raise HarnessError("control_lost") from error
        finally:
            try:
                control.setblocking(previous)
            except OSError:
                pass

    def _refuse(self, launch: dict[str, Any], frame: dict[str, Any]) -> None:
        """Best-effort refusal: the decision was already recorded, so a lost channel is moot."""
        try:
            self._send(launch, frame)
        except HarnessError:
            pass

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
        """Signal this case's own worker, but never one it has already reaped.

        A number that `waitpid` already returned may name a different process by the time a
        kill follows, so a reaped worker is not signalled again from teardown.
        """
        if launch.get("reaped"):
            return
        try:
            os.kill(launch["pid"], signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass

    def _reap(self, pid: int) -> int | None:
        """Reap a worker that was killed, with a non-blocking wait inside a short bound.

        A timeout returns `None`: nothing was reaped, so nothing here is a confirmed exit
        status, and no pid is left claimed as ended by this run.
        """
        end = time.monotonic() + REAP_SECONDS
        while True:
            try:
                finished, status = os.waitpid(pid, os.WNOHANG)
            except ChildProcessError:
                return 0
            if finished == pid:
                if os.WIFSIGNALED(status):
                    return -os.WTERMSIG(status)
                return os.WEXITSTATUS(status)
            if time.monotonic() >= end:
                # No wait is unbounded: the row is settled from what is already known, and
                # an unreaped worker is not reported as a confirmed exit status.
                return None
            time.sleep(EXIT_POLL_SECONDS)

    def _wait_exit(self, launch: dict[str, Any], deadline: float) -> int | None:
        """Wait for a natural exit, but only while the stop predicate stays silent."""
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
            if self._stop_state(launch, deadline) is not None:
                # A denial, a lost observation, a signal or an expired bound ends the wait;
                # the caller kills, reaps and drains in its bounded cleanup phase.
                return None
            at_end = self._drain_output_until(launch, min(deadline, time.monotonic() + EXIT_POLL_SECONDS))
            if at_end or self._output_state(launch) != OUTPUT_OPEN:
                # A settled or faulted pipe is not polled again, so this waits for the worker
                # to finish exiting instead of spinning on a descriptor it can no longer read.
                time.sleep(EXIT_POLL_SECONDS)

    def _drain_output_until(self, launch: dict[str, Any], deadline: float) -> bool:
        """Read worker output until a confirmed end-of-file, the deadline, or a stop.

        True means end-of-file was confirmed for this case's pipe; that answer is recorded on
        the launch record, so a later cleanup read answers it without touching a descriptor
        that has already been closed. A hard read or select fault is latched instead: it is
        never an end-of-file, and neither is a descriptor that is already gone. A quiet poll,
        a bounded timeout or a stop predicate ends one read without deciding anything about
        the pipe, so a late read can still settle it cleanly.

        A stop ends the live read so the case can be killed, reaped and drained promptly. The
        bounded cleanup phase sets `cleanup` on the launch record and is not cut short by it,
        which is what keeps a dying worker's last bytes from being dropped.
        """
        state = self._output_state(launch)
        if state != OUTPUT_OPEN:
            # A confirmed end-of-file stays settled; a latched fault stays a fault.
            return state == OUTPUT_EOF
        output = launch.get("output", -1)
        if not isinstance(output, int) or output < 0:
            # A descriptor that is gone without a confirmed end-of-file is an incomplete
            # account of the worker's output, never an end-of-file.
            return False
        cleanup = bool(launch.get("cleanup"))
        while True:
            if not cleanup and self._stop_state(launch, None) is not None:
                return False
            try:
                chunk = os.read(output, 8192)
            except (BlockingIOError, InterruptedError):
                chunk = None
            except OSError:
                # A read fault is a hard fault: latch it and dispose the descriptor once, so
                # no later read can report this pipe as drained.
                self._fault_output(launch)
                return False
            if chunk is None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    # A quiet poll that ran out of time decides nothing: the pipe stays open
                    # for a later read.
                    return False
                if not cleanup and self._stop_state(launch, None) is not None:
                    return False
                try:
                    select.select([output], [], [], min(remaining, 0.05))
                except OSError:
                    self._fault_output(launch)
                    return False
                # A short slice that went unreadable is not the end of the drain: the loop
                # keeps polling until the real deadline, EOF, the cap or a stop predicate.
                continue
            if not chunk:
                self._confirm_output_eof(launch)
                return True
            launch["outputBytes"] += len(chunk)
            if self._output_capped(launch):
                launch["capped"] = True
                return False

    def _output_state(self, launch: dict[str, Any]) -> str:
        """The recorded accounting state, or an open pipe when nothing was recorded yet."""

        state = launch.get("outputState")
        return state if state in OUTPUT_STATES else OUTPUT_OPEN

    def _confirm_output_eof(self, launch: dict[str, Any]) -> None:
        """Record a confirmed end-of-file and dispose the owned descriptor once."""

        if self._output_state(launch) != OUTPUT_FAULT:
            launch["outputState"] = OUTPUT_EOF
        self._close_output(launch)

    def _fault_output(self, launch: dict[str, Any]) -> None:
        """Latch a hard read or select fault and dispose the owned descriptor once.

        The latch outranks everything a later cleanup read could say, so a fault can never be
        turned into an end-of-file and a repeated cleanup finds nothing left to poll.
        """

        launch["outputState"] = OUTPUT_FAULT
        self._close_output(launch)

    def _close_output(self, launch: dict[str, Any]) -> bool:
        """Dispose the owned descriptor at most once. True means disposed, never drained.

        Disposal is bookkeeping, never evidence: whether this pipe reached a confirmed
        end-of-file is recorded by the drain alone, in the launch record's output state, so a
        descriptor closed without one still leaves the row output_unsettled. The handle is
        cleared before the close, so a refused close cannot be retried against a number another
        owner may already hold, and a repeated call disposes nothing a second time.
        """

        output = launch.get("output", -1)
        if isinstance(output, int) and output >= 0:
            launch["output"] = -1
            if self._output_state(launch) == OUTPUT_OPEN:
                # Gone without a confirmed end-of-file: an incomplete account of the output,
                # never an end-of-file.
                launch["outputState"] = OUTPUT_CLOSED
            try:
                os.close(output)
            except OSError:
                pass
            return True
        # Already disposed by an earlier drain, fault or cleanup call. Ownership is what this
        # answers, so a settled or faulted pipe is reported as disposed and closed no further.
        return self._output_state(launch) in {OUTPUT_EOF, OUTPUT_FAULT, OUTPUT_CLOSED}

    # -- framing and bounds ------------------------------------------------

    def _receive(
        self, launch: dict[str, Any], timeout: float, *, allow_descriptors: int = 0
    ) -> tuple[dict[str, Any] | None, list[int]]:
        control = launch.get("control")
        if control is None:
            return None, []
        end = time.monotonic() + max(0.0, timeout)
        while True:
            # Every wait is also a stop check: a denial, a lost observer, a signal or the
            # exhausted bound ends the wait here instead of after the next frame arrives.
            if self._stop_state(launch, end) is not None:
                return None, []
            # The watch set is rebuilt from what this case still owns on every pass, so a
            # descriptor a drain has just closed is never polled again.
            watch = self._watch(launch)
            if not watch:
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
            output = launch.get("output", -1)
            if isinstance(output, int) and output >= 0 and output != watch[0] and output in readable:
                # Output is drained before the channel is read, so nothing a worker wrote is
                # dropped. The loop then rebuilds its watch set: a pipe this drain confirmed
                # ended, or faulted, is gone from the next select - which cannot turn into a
                # spurious error and cannot swallow a frame already waiting on the channel.
                self._drain_output_until(launch, time.monotonic() + 0.01)
                if self._output_capped(launch):
                    launch["capped"] = True
                    return None, []
                continue
            try:
                frame, descriptors, size = ipc.recv_frame(control, allow_descriptors=allow_descriptors)
            except ipc.ProtocolError as error:
                # The peer spent those bytes even though the frame was refused, so they still
                # count against the aggregate bound.
                launch["outputBytes"] += max(0, int(getattr(error, "received", 0) or 0))
                if self._output_capped(launch):
                    launch["capped"] = True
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

    def _watch(self, launch: dict[str, Any]) -> list[int]:
        """The descriptors this case may still poll: the channel, and an open output pipe."""

        control = launch.get("control")
        if control is None:
            return []
        try:
            watch = [control.fileno()]
        except OSError:
            return []
        output = launch.get("output", -1)
        if self._output_state(launch) == OUTPUT_OPEN and isinstance(output, int) and output >= 0:
            watch.append(output)
        return watch

    def _await_frame(self, launch: dict[str, Any], deadline: float) -> dict[str, Any] | None:
        """One frame, or nothing: the protocol parser decides whether it means anything."""
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return None
        frame, descriptors = self._receive(launch, remaining)
        for descriptor in descriptors:
            try:
                os.close(descriptor)
            except OSError:
                pass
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
        # The row reports the counters the case recorded: settlement decides the status and
        # the first issue, never how much of the case happened.
        planned = outcome.planned or len(case.turns)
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

    def _termination(self) -> str:
        """Why the run stopped, which is not the same question as how many rows settled.

        Every admitted ordinal settles exactly once even when the batch is cut short, so a
        settled-count comparison would call an interrupted run complete - the very case a
        real signal produces when it arrives with an active wave and an empty queue. Only a
        cancellation this run actually took (a signal, the batch deadline, a thread that
        would not join) makes the termination interrupted; a signal that arrives after the
        work is finished changes nothing here.
        """
        return "interrupted" if self._cancel_reason is not None else "completed"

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
        if launch.get("halt"):
            return self._halt_rule(launch.get("halt"))
        if launch.get("capped"):
            return "run.output_cap"
        if time.monotonic() >= deadline:
            return "run.deadline"
        return "run.control_lost"

    def _failure_rule(self, failure: Any) -> str:
        """`stage_code` for a bounded worker failure, or a protocol fault.

        The pair is asked of the protocol's own state table rather than of the two closed
        vocabularies separately, so the supervisor cannot accept a combination the reader
        refuses - nor refuse one it accepts - by keeping a second list of its own.
        """
        if not isinstance(failure, Failure):
            return "protocol_frame"
        if not protocol.failure_pair_allowed(failure.stage, failure.code, failure.turn):
            return "protocol_frame"
        return f"{failure.stage}_{failure.code}"[:64]
