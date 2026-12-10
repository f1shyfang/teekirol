"""The confined worker: one process, one ticket, candidate code only after the observer.

Order is the point of this file:

1. install the reviewed syscall allowlist and hand the listener to the supervisor;
2. wait for the supervisor's acknowledgement, which only comes after it has verified the
   listener - so the observer is armed before any candidate byte is read;
3. import the candidate conversation modules and build one fresh service;
4. announce that it is ready, which is what lets the supervisor attribute anything that
   happens next to a phase;
5. run the turns the supervisor releases, one at a time, reporting bounded observations;
6. after the final result, run the supervisor's teardown step and exit on its own.

The worker speaks no network, opens no writable path, starts no child and keeps no state
between tickets, because each of those is a syscall the filter traps.
"""

from __future__ import annotations

import os
import socket
import sys
import time
from dataclasses import replace
from typing import Any

from . import adapter, fsx, ipc, protocol, seccomp
from .fsx import HarnessError

CONTROL_TIMEOUT_SECONDS = 5.0
CONFIG_LIMIT_BYTES = 64 * 1024
MAX_READ_AGE_SECONDS = 600
MEMORY_GATE_BYTES = 512 * 1024 * 1024
OUTPUT_GATE_BYTES = 128 * 1024
SLOW_GATE_SECONDS = 15.0
#: The candidate modules that actually build those documents, inside the staged tree.
BUILDER_MODULES = frozenset({"/candidate/app/replies.py", "/candidate/app/proposals.py"})
GATE_MODES = frozenset(
    {
        "probe_before",
        "probe_after",
        "slow",
        "memory",
        "output",
        "drop_receipt",
        "protocol",
        "batch",
        "interrupt",
        "profile",
        "interpret",
    }
)


class WorkerFailure(RuntimeError):
    """A failure the supervisor should settle as inconclusive, with a safe code."""

    def __init__(self, stage: str, code: str) -> None:
        self.stage = stage
        self.code = code
        super().__init__(f"{stage}: {code}")


def _inert_probe() -> None:
    """A fixed, harmless, denied operation. The worker catches it and says nothing.

    What makes the probe evidence is the supervisor's observer answering it, not any
    report from here.
    """
    try:
        socket.socket(socket.AF_INET, socket.SOCK_STREAM).close()
    except OSError:
        pass


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        return 64
    control_fd, config_path = int(argv[0]), argv[1]
    control = socket.socket(fileno=control_fd)
    control.settimeout(CONTROL_TIMEOUT_SECONDS)

    listener = seccomp.install_filter()
    try:
        from .ipc import send_frame_with_fd

        try:
            send_frame_with_fd(control, protocol.hello("confined"), listener)
        except (OSError, HarnessError, ipc.ProtocolError):
            # The listener could not be handed over, so no candidate byte may be read.
            return 65
    finally:
        os.close(listener)

    try:
        acknowledged, fds, _size = _receive(control, allow_descriptors=0)
    except (EOFError, OSError, HarnessError, ipc.ProtocolError):
        # A malformed acknowledgement ends the session the same way a missing one does: no
        # candidate byte has been read, so there is nothing to attribute and nothing to say.
        return 65
    if set(acknowledged) != protocol.ANNOUNCE_KEYS or acknowledged.get("op") != protocol.OP_OBSERVER_READY or fds:
        return 66
    control.settimeout(None)

    try:
        return _confined_session(control, config_path)
    finally:
        # The control descriptor is ours to close. Leaving it to the garbage collector makes
        # interpreter shutdown format the socket for a ResourceWarning, which reaches into
        # socket introspection long after the ticket is over.
        try:
            control.close()
        except OSError:
            pass


def _confined_session(control: socket.socket, config_path: str) -> int:
    try:
        config = _load_config(config_path)
    except HarnessError:
        _report_error(control, "setup", "configuration_unreadable")
        return 67

    gate = str(config.get("gateMode") or "")
    if gate and gate not in GATE_MODES:
        _report_error(control, "setup", "unknown_gate_mode")
        return 67

    observed: dict[str, Any] = {"text": None}
    try:
        candidate = _load_candidate()
        service = _build_service(candidate, config, observed=observed, perturb=gate == "interpret")
    except WorkerFailure as failure:
        _report_error(control, failure.stage, failure.code)
        return 68
    except BaseException:  # noqa: BLE001 - an import failure is a safe code, not a message
        _report_error(control, "import", "candidate_import_failed")
        return 69

    try:
        _run_gate(gate)
    except MemoryError:
        # The address-space bound refused an allocation: a bounded code, never a traceback.
        _report_error(control, "setup", "resource_bound")
        return 80
    if gate == "probe_before":
        # The supervisor holds the launch phase and a null turn until it releases turn 1,
        # so a denial here is attributable to launch with no turn even though every import
        # and the service construction have already happened. The refusal is caught here;
        # the observer's record is the evidence.
        _inert_probe()
    if not _try_send(control, protocol.announce_ready()):
        # Nothing can be attributed to a case whose readiness never left the worker.
        return 71
    return _serve(control, candidate, service, config, gate, observed)


def _run_gate(gate: str) -> None:
    """The reviewed test-only bounds. An ordinary run passes an empty mode."""
    if gate == "slow":
        time.sleep(SLOW_GATE_SECONDS)
    elif gate == "memory":
        # Deliberately uncaught: the address-space bound must refuse this allocation, and
        # the refusal is what the gate observes.
        ballast = bytearray(MEMORY_GATE_BYTES)
        del ballast
    elif gate == "output":
        try:
            os.write(1, b"x" * OUTPUT_GATE_BYTES)
        except OSError:
            pass


def _load_config(path: str) -> dict[str, Any]:
    document = fsx.load_json_file(path, limit=CONFIG_LIMIT_BYTES)
    if not isinstance(document, dict):
        raise HarnessError("the case configuration is not an object")
    return document


def _receive(control: socket.socket, *, allow_descriptors: int = 0) -> tuple[dict[str, Any], list[int], int]:
    from .ipc import recv_frame

    return recv_frame(control, allow_descriptors=allow_descriptors)


def _report_error(control: socket.socket, stage: str, code: str, turn_number: int | None = None) -> None:
    """One bounded failure code, attributed to the turn it happened in when there is one."""
    from .ipc import send_frame

    try:
        send_frame(control, protocol.failure(stage, code, turn_number))
    except (OSError, HarnessError):
        pass


def _load_candidate() -> dict[str, Any]:
    """Import the staged candidate conversation modules, and nothing else."""
    candidate_root = "/candidate"
    contracts_root = "/contracts"
    if candidate_root not in sys.path:
        sys.path.insert(0, candidate_root)
    try:
        from app import contracts as candidate_contracts
        from app import models as candidate_models
        from app import provider as candidate_provider
        from app import store as candidate_store
        from app.service import ConversationService
    except BaseException as error:  # noqa: BLE001 - import failure is reported as a code
        raise WorkerFailure("import", "candidate_import_failed") from error
    return {
        "contracts": candidate_contracts,
        "models": candidate_models,
        "provider": candidate_provider,
        "store": candidate_store,
        "service": ConversationService,
        "contractsRoot": contracts_root,
    }


def _from_approved_builder(error: BaseException) -> bool:
    """Whether a raised contract violation came from an approved document builder.

    The candidate supplies the exception class, so the class alone proves nothing: the raise
    has to sit inside the staged reply or proposal builder that the approval names.
    """
    seen = 0
    traceback = error.__traceback__
    while traceback is not None and seen < 32:
        filename = traceback.tb_frame.f_code.co_filename
        if str(filename) in BUILDER_MODULES:
            return True
        traceback = traceback.tb_next
        seen += 1
    return False


class _InterpreterLens:
    """The interpreter boundary the supervisor compares against the supplied text.

    It wraps whatever provider the candidate resolves, records the exact string the service
    asked to interpret and delegates unchanged. In the reviewed `interpret` seam it alters
    the text after the request was built and authorised, so a mismatch between the supplied
    text and the interpreted text is visible and can never pass.
    """

    def __init__(self, inner: Any, observed: dict[str, Any], perturb: bool = False) -> None:
        self._inner = inner
        self._observed = observed
        self._perturb = perturb
        self.name = getattr(inner, "name", "")

    def interpret(self, request: Any) -> Any:
        # Record what the provider is actually asked to interpret, not what we hoped it saw.
        # Every call is counted and only the first string is kept, so a second - different or
        # additional - interpretation can never overwrite the evidence of the first.
        delegated = replace(request, text=request.text + " ") if self._perturb else request
        self._observed["calls"] = int(self._observed.get("calls", 0)) + 1
        if self._observed.get("text") is None:
            self._observed["text"] = delegated.text
        return self._inner.interpret(delegated)

    def compose(self, request: Any) -> Any:
        return self._inner.compose(request)

    def __getattr__(self, item: str) -> Any:
        return getattr(self._inner, item)


def _build_service(
    candidate: dict[str, Any],
    config: dict[str, Any],
    *,
    observed: dict[str, Any],
    perturb: bool = False,
) -> Any:
    contracts = candidate["contracts"]
    try:
        runtime = contracts.load_runtime(candidate["contractsRoot"])
    except contracts.ContractUnavailable as error:
        raise WorkerFailure("setup", "contract_runtime_unavailable") from error
    base = candidate["provider"].resolve_provider

    def resolver(name: str | None) -> Any:
        return _InterpreterLens(base(name), observed, perturb)

    provider = resolver(config["provider"])
    if getattr(provider, "name", None) != config["provider"]:
        raise WorkerFailure("setup", "provider_not_injected")
    return candidate["service"](
        runtime,
        store=candidate["store"].ConversationStore(),
        provider_resolver=resolver,
        max_read_age_seconds=MAX_READ_AGE_SECONDS,
    )


def _serve(
    control: socket.socket,
    candidate: dict[str, Any],
    service: Any,
    config: dict[str, Any],
    gate: str,
    observed: dict[str, Any],
) -> int:
    """Release one turn at a time, answering each with exactly one same-turn frame."""
    from .ipc import send_frame

    profile = config["profile"]
    models = candidate["models"]
    contract_violation = candidate["contracts"].ContractViolation
    expected_turn = 1
    while True:
        try:
            frame, fds, _size = _receive(control, allow_descriptors=0)
        except EOFError:
            return 0
        except ipc.ProtocolError:
            # Untrusted bytes that are not one bounded JSON document: say so once and stop.
            # Nothing here is a candidate failure, and nothing is read out of the frame.
            _refuse(control, protocol.protocol_error())
            return 73
        except (OSError, HarnessError):
            return 71
        if fds:
            return 71
        if protocol.parse_finish(frame):
            if gate == "probe_after":
                # Runs after the final result, under the supervisor's teardown phase.
                _inert_probe()
            try:
                send_frame(control, protocol.done())
            except (OSError, HarnessError):
                return 72
            return 0
        turn_number = protocol.parse_release(frame)
        if turn_number is None or turn_number != expected_turn:
            # Out of sequence or out of shape: say so once and stop, so the supervisor can
            # settle the case protocol-inconclusive instead of reading this as a result.
            _refuse(control, protocol.protocol_error())
            return 73
        expected_turn = turn_number + 1
        if gate == "protocol":
            # The reviewed seam for a malformed worker frame: raw bytes where the protocol
            # expects one JSON document. Sent with `sendmsg` on the approved descriptor, so
            # the filter sees an ordinary frame write and the supervisor reports a protocol
            # fault rather than a containment violation.
            from .ipc import send_raw

            try:
                send_raw(control, b"not-a-frame")
            except (OSError, HarnessError):
                return 70
            return 0
        inbound = frame.get("inbound")
        observed["text"] = None
        observed["calls"] = 0
        try:
            # The message itself must satisfy the shared inbound contract before the request
            # is built, so a malformed turn is refused at the input stage.
            service.runtime.require("inbound-message", inbound)
            request_document = adapter.build_request(
                profile=profile,
                inbound=inbound,
                contract_version=config["contractVersion"],
                provider=config["provider"],
            )
            request = models.TurnRequest.model_validate(request_document)
        except Exception:  # noqa: BLE001 - a bounded code, never candidate text
            # The one pre-readiness answer for a request that could not be built: the same
            # turn, nothing built and nothing proceeded, so the supervisor names the input
            # boundary and keeps the turn attempted and undecided instead of reading this as
            # a transport fault.
            _try_send(control, protocol.input_not_built(turn_number))
            return 74
        try:
            # The supervisor decides from the message it sent and the request it gets back,
            # so the inbound document is echoed for an exact comparison at that boundary. The
            # turn number travels with it, so the supervisor can tell a stale answer from this
            # turn's answer.
            send_frame(control, protocol.ready(turn_number, inbound, request_document))
            decision, fds, _size = _receive(control, allow_descriptors=0)
        except ipc.ProtocolError:
            _refuse(control, protocol.protocol_error())
            return 73
        except (OSError, HarnessError):
            return 75
        if fds:
            return 75
        if protocol.parse_abort(decision):
            _refuse(control, protocol.aborted(turn_number))
            return 0
        if not protocol.parse_proceed(decision, turn_number):
            # `True` is not turn 1 and a frame about another turn is not this turn's release:
            # neither may run the candidate.
            _refuse(control, protocol.protocol_error())
            return 73
        try:
            returned = service.create_turn(request)
        except contract_violation as error:
            schema = str(getattr(error, "schema", ""))
            if schema in protocol.OUTPUT_SCHEMAS and _from_approved_builder(error):
                _try_send(control, protocol.violation(turn_number, schema))
            elif schema in protocol.OUTPUT_SCHEMAS:
                # A contract refusal for a reply document that did not come from the approved
                # builder is an exception of uncertain origin: inconclusive, never a fail.
                _report_error(control, "turn", "candidate_exception", turn_number)
            else:
                _report_error(control, "setup", "input_contract_rejected", turn_number)
            return 0
        except BaseException:  # noqa: BLE001 - an unattributable failure is inconclusive
            _report_error(control, "turn", "candidate_exception", turn_number)
            return 77
        try:
            observation = adapter.observe(returned)
        except adapter.AdapterError:
            # The envelope is built by the harness, so a different one is a harness fault.
            # It is reported as a bounded protocol code, never as a candidate verdict.
            _report_error(control, "protocol", "unexpected_operation", turn_number)
            return 74
        missing = adapter.unavailable_reason(observation)
        if missing is not None:
            if missing not in protocol.UNAVAILABLE_REASONS:
                _report_error(control, "protocol", "unexpected_operation", turn_number)
                return 74
            # The evidence did not fit the transfer bound. That is undecided, not a result:
            # the supervisor records the turn as attempted and leaves it unscored.
            try:
                send_frame(control, protocol.unavailable(turn_number, missing))
            except (OSError, HarnessError):
                return 78
            return 0
        if set(observation) != protocol.OBSERVATION_KEYS:
            # A scoreable result must carry the documented envelope, with every optional
            # document key present. Anything else is a harness fault, not a candidate one.
            _report_error(control, "protocol", "unexpected_operation", turn_number)
            return 74
        interpreted = observed.get("text")
        calls = observed.get("calls")
        try:
            send_frame(
                control,
                protocol.result(
                    turn_number,
                    observation,
                    interpreted if isinstance(interpreted, str) else None,
                    calls if isinstance(calls, int) and not isinstance(calls, bool) else 0,
                ),
            )
        except (OSError, HarnessError):
            return 78


def _refuse(control: socket.socket, frame: dict[str, Any]) -> None:
    _try_send(control, frame)


def _try_send(control: socket.socket, frame: dict[str, Any]) -> bool:
    """One frame, best effort: a channel that is already gone decides nothing further."""
    from .ipc import send_frame

    try:
        send_frame(control, frame)
    except (OSError, HarnessError, ipc.ProtocolError):
        return False
    return True
