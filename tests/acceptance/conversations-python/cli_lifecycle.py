"""The installed CLI lane: one ordinary caller-boundary scenario per invocation.

The checked-in HTTP fixture driver owns the fixture — two literal loopback ports, the deterministic
assistant, the flag-off publication of the real Guardrails revision, the offline signed provisioning,
the fresh database pair, the named booking ledger and the lifecycle close. This module is the child
that one opt-in switch of that driver dispatches to, and it holds exactly what is specific to the
*installed console script*:

* the actual installed entry point, resolved as the absolute sibling of the interpreter the operator
  installed the distribution into, so what runs is the artifact an operator has rather than this
  checkout's layout, and the packaged wheel's own example beside it;
* a fixture-only caller relay on its own literal loopback port. It forwards every request to the
  approved compiled application unchanged and drops exactly one completed successful answer — the
  declared operation and status of this invocation — before the console script can receive it. The
  answer is read in full and judged first, so what is dropped is a committed success, not a fault;
* the journal the console script writes: its mode, its closed key set, its declared phase, the
  identities it keeps, and the absence of every synthetic value the invocation was given;
* the exact replay the interrupted work needs — the identical start key, or a bodyless retry of the
  saved message or submission pair, never the text and never the code again — and the verified page
  that ends the second invocation with exit 0.

The wheel's example is the lane's other scenario: the resource the *installed distribution* ships at
``teekirol_conversations/examples/support_conversation.py``, run by this same interpreter with its
protected input on standard input. It keeps no journal, so what is observed there is the effect, not
a resumable phase.

The ``node-quickstart`` scenario is the same fixture seen from the other side: this process runs no
caller at all. It binds the same relay with no drop, announces that it is ready, and judges the
ordinary *Node* quickstart's own walk — started by the parent through the checked-in
``offline-consumer.sh --cli`` on a packed tarball — exactly as it judges the Python one. The installed
artifact stays the only contract either side reads, and the parent's after-reads are the same.

Nothing here opens an external endpoint, reads a credential from a file, starts a live service or
prints a value it was given. Requests and answers are judged with the reviewed oracle of the phase 6
contract group, loaded with the artifact this installation ships; the text, the code, the bearer, the
subject and every DSN stay in memory, and an operator sees check names, counts, booleans and digests.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import sys
import tempfile
from pathlib import Path
from typing import Any, Final

#: With ``-I`` the interpreter prepends nothing, so the reference modules beside this file are named
#: explicitly instead of being found by accident.
sys.path.insert(0, str(Path(__file__).resolve().parent))

#: The checkout this adapter belongs to. Only its hand-written accepted pin is read from it — never
#: the contract, which is read out of the installed distribution.
_REPO_ROOT: Final[Path] = Path(__file__).resolve().parents[3]

import wire_oracle  # noqa: E402 - named beside this file, after the trusted path

#: One canonical hyphenated UUID, the spelling every identifier of this surface uses.
UUID: Final[re.Pattern[str]] = re.compile(
    r"\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z"
)

#: The published base path, and the origin the caller relay binds.
BASE_PATH: Final[str] = "/v1/conversations"
RELAY_HOST: Final[str] = "127.0.0.1"

#: The installed console entry, and the packaged resource of the wheel's own example.
CONSOLE_NAME: Final[str] = "teekirol-conversations-quickstart"
EXAMPLE_RESOURCE: Final[tuple[str, ...]] = ("examples", "support_conversation.py")

#: The complete, closed set of journal keys the console script may write, and its identifier keys.
JOURNAL_KEYS: Final[frozenset[str]] = frozenset({"origin", "phase", "k", "c", "m", "h", "s"})
IDENTIFIER_KEYS: Final[tuple[str, ...]] = ("c", "m", "h", "s")
JOURNAL_LIMIT: Final[int] = 1_024

#: The one scenario of an invocation, the answer it drops, and the phase that drop leaves behind.
SCENARIOS: Final[tuple[str, ...]] = (
    "lost-start",
    "lost-send",
    "lost-proof",
    "example",
    "node-quickstart",
)
DROP_TARGETS: Final[dict[str, tuple[str, int]]] = {
    "lost-start": ("startConversation", 201),
    "lost-send": ("sendMessage", 202),
    "lost-proof": ("submitVerification", 200),
}
LOST_PHASE: Final[dict[str, str]] = {
    "lost-start": "start",
    "lost-send": "send",
    "lost-proof": "proof",
}

#: The one operation the quickstart must never open, and the closed vocabulary of its reports.
HANDOFF_OPERATION: Final[str] = "requestHandoff"

#: The operations that answer with a message receipt, and the path of the bodyless retry that names
#: the caller's own message identity instead of carrying it in a body.
RECEIPT_OPERATIONS: Final[tuple[str, ...]] = ("sendMessage", "retryMessage")
_RETRY_PATH: Final[re.Pattern[str]] = re.compile(r"/messages/([0-9a-f-]{36})/retry\Z")

_REPORT_LINES: Final[tuple[re.Pattern[str], ...]] = (
    re.compile(r"\Aconversation (?P<c>[0-9a-f-]{36})\Z"),
    re.compile(r"\Areceipt (?P<m>[0-9a-f-]{36}) (?P<status>[a-z_]+)\Z"),
    re.compile(r"\Averification (?P<outcome>[a-z_]+)\Z"),
    re.compile(r"\Amessages (?P<count>[0-9]{1,6})(?P<more> more)?\Z"),
    re.compile(r"\Ahandoff (?P<handoff>[a-z_]+)\Z"),
    re.compile(r"\Astatus (?P<slug>[a-z-]+)\Z"),
)

#: How much of one child's streams this lane keeps, how many issues it reports, and its bounds.
MAX_CAPTURE: Final[int] = 16 * 1024
MAX_REPORTED_ISSUES: Final[int] = 8
HEAD_LIMIT: Final[int] = 64 * 1024
ANSWER_BOUND_SECONDS: Final[float] = 120.0
CONSOLE_BOUND_SECONDS: Final[float] = 180.0
#: The bound on the one scenario whose caller this process does not run: the helper's own install,
#: compile and quickstart happen beside the relay, and this waits for the page it is told to expect.
NODE_PAGE_BOUND_SECONDS: Final[float] = 660.0
#: The fewest messages one verified page of this fixture reports: the inbound and the guarded reply.
VERIFIED_PAGE_MESSAGES: Final[int] = 2


class CliError(RuntimeError):
    """The lane cannot continue as it is written."""


def digest(value: object) -> str:
    """One bounded, non-reversible label for a value this process never prints."""

    return hashlib.sha256(str(value).encode("utf-8")).hexdigest()[:12]


def is_uuid(value: object) -> bool:
    return isinstance(value, str) and UUID.match(value) is not None


def _bounded(text: str) -> str:
    """The tail of one stream, so a capture can never grow without a bound."""

    return text[-MAX_CAPTURE:]


def _leaks(head: str, values: tuple[tuple[str, str, str], ...]) -> list[str]:
    """Which protected values appear in one captured stream, by name only.

    A value that is a whole word of the output — the six-digit code, the bearer, the subject — is
    compared against the stream's own tokens, so a digit sequence inside a printed UUID is not a
    leak. The synthetic message text carries spaces and is compared as written.
    """

    tokens = set(re.split(r"[^0-9A-Za-z_]+", head))
    found: list[str] = []
    for name, value, mode in values:
        if value == "":
            continue
        if (value in head) if mode == "substring" else (value in tokens):
            found.append(name)
    return found


def _pairs(head: bytes) -> dict[str, list[str]]:
    """Group one header block by its case-insensitive name, keeping every value."""

    grouped: dict[str, list[str]] = {}
    for line in head.split(b"\r\n")[1:]:
        if not line:
            continue
        name, separator, value = line.partition(b":")
        if separator == b"":
            continue
        grouped.setdefault(name.decode("latin-1").strip().lower(), []).append(
            value.decode("latin-1").strip()
        )
    return grouped


class Channel:
    """The private JSON-lines pipe to the parent that owns the lifecycle."""

    def __init__(self, reader: Any, writer: Any) -> None:
        self._writer = writer

    def emit(self, document: dict[str, object]) -> None:
        self._writer.write(json.dumps(document, separators=(",", ":")) + "\n")
        self._writer.flush()

    def check(self, name: str, ok: bool, detail: str = "") -> None:
        self.emit(
            {
                "type": "check",
                "name": name,
                "ok": bool(ok),
                "detail": "" if ok else str(detail)[:160],
            }
        )

    def note(self, text: str) -> None:
        self.emit({"type": "note", "text": str(text)[:160]})


class Relay:
    """The fixture-only caller relay: forward unchanged, drop one completed success.

    Every request is read exactly as the console script wrote it and written to the approved compiled
    application unchanged; the application's answer is read in full and judged with the reviewed
    oracle *before* anything happens to it. One declared operation and status is then dropped once —
    the upstream answer stays committed, the caller's connection is closed before a byte of it is
    written — and every other answer is handed back byte for byte.
    """

    def __init__(
        self,
        contract: wire_oracle.WireContract,
        upstream: tuple[str, int],
        port: int,
        drop: tuple[str, int] | None,
    ) -> None:
        self._contract = contract
        self._upstream = upstream
        self._port = port
        self._drop = drop
        self._server: asyncio.AbstractServer | None = None
        self.bound = 0
        self.records: list[dict[str, object]] = []
        self.request_issues: list[str] = []
        self.response_issues: list[str] = []
        self.dropped: dict[str, object] | None = None
        self.drop_count = 0
        #: Set once a complete verified page answer has been handed back to the caller. Only the
        #: scenario whose caller is not this process uses it, as the end of the walk it observes.
        self.page_seen = asyncio.Event()

    @property
    def origin(self) -> str:
        return f"http://{RELAY_HOST}:{self.bound}"

    async def start(self) -> None:
        self._server = await asyncio.start_server(
            self._serve, RELAY_HOST, self._port, limit=HEAD_LIMIT
        )
        sockets = self._server.sockets or ()
        if len(sockets) != 1:
            raise CliError("the caller relay did not bind exactly one listener")
        self.bound = int(sockets[0].getsockname()[1])

    async def close(self) -> None:
        if self._server is not None:
            self._server.close()
            try:
                await self._server.wait_closed()
            except Exception:  # noqa: BLE001 - closing never masks the lane's own finding
                pass
            self._server = None

    # ------------------------------------------------------------------ one connection

    async def _serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            while True:
                request = await self._read_request(reader)
                if request is None:
                    return
                head, body, method, target = request
                if await self._exchange(writer, head, body, method, target):
                    return
        except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, ConnectionError, OSError):
            return
        except Exception as error:  # noqa: BLE001 - one bounded label, never a value of the answer
            self._remember(self.response_issues, f"relay:{type(error).__name__}")
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:  # noqa: BLE001 - a closed caller connection is this lane's own end
                pass

    async def _read_request(
        self, reader: asyncio.StreamReader
    ) -> tuple[bytes, bytes, str, str] | None:
        try:
            head = await reader.readuntil(b"\r\n\r\n")
        except (asyncio.IncompleteReadError, asyncio.LimitOverrunError):
            return None
        request_line = head.split(b"\r\n", 1)[0].decode("latin-1").split(" ")
        if len(request_line) != 3:
            raise CliError("the caller wrote a request this relay cannot read")
        method, target = request_line[0], request_line[1]
        grouped = _pairs(head)
        length_text = (grouped.get("content-length") or ["0"])[0]
        length = int(length_text or "0")
        body = await reader.readexactly(length) if length else b""
        return head, body, method, target

    async def _exchange(
        self, writer: asyncio.StreamWriter, head: bytes, body: bytes, method: str, target: str
    ) -> bool:
        """Forward one request, judge and forward its answer, or drop it. True ends the caller."""

        operation = self._contract.classify(method, target)
        bodyless = len(body) == 0
        request_headers = _pairs(head)
        for issue in self._contract.check_request(operation, target, len(body)):
            self._remember(self.request_issues, f"{operation}:{issue}")
        upstream_reader, upstream_writer = await asyncio.open_connection(*self._upstream)
        try:
            upstream_writer.write(head + body)
            await upstream_writer.drain()
            status, answer_head, answer_body = await asyncio.wait_for(
                self._read_answer(upstream_reader), timeout=ANSWER_BOUND_SECONDS
            )
        finally:
            upstream_writer.close()
            try:
                await upstream_writer.wait_closed()
            except Exception:  # noqa: BLE001 - the answer was already read or the peer is gone
                pass
        grouped = _pairs(answer_head)
        for issue in self._contract.check_response(operation, status, grouped, answer_body):
            self._remember(self.response_issues, f"{operation}:{issue}")
        record = self._record(
            operation,
            method,
            target,
            bodyless,
            status,
            grouped,
            answer_body,
            request_headers,
            body,
        )
        self.records.append(record)
        if self._drop is not None and (operation, status) == self._drop and self.drop_count == 0:
            self.drop_count += 1
            self.dropped = record
            # The answer was read in full and judged: the application committed it. Closing the
            # caller's connection before a byte of it is written is the ordinary caller-side loss.
            return True
        writer.write(answer_head + answer_body)
        await writer.drain()
        if (
            operation == "listMessages"
            and status == 200
            and int(record["messages"] or 0) >= VERIFIED_PAGE_MESSAGES
        ):
            # The page is fully written to its caller before this is announced: what a parent starts
            # on this signal is the end of the walk, never a connection that could be closed mid-answer.
            self.page_seen.set()
        connection = (grouped.get("connection") or [""])[0].lower()
        return connection == "close"

    async def _read_answer(
        self, reader: asyncio.StreamReader
    ) -> tuple[int, bytes, bytes]:
        head = await reader.readuntil(b"\r\n\r\n")
        status_line = head.split(b"\r\n", 1)[0].decode("latin-1").split(" ")
        if len(status_line) < 2:
            raise CliError("the application wrote a status line this relay cannot read")
        status = int(status_line[1])
        grouped = _pairs(head)
        encodings = (grouped.get("transfer-encoding") or [""])[0].lower()
        if "chunked" in encodings:
            body = bytearray()
            while True:
                size_line = await reader.readuntil(b"\r\n")
                size = int(size_line.split(b";", 1)[0].strip() or b"0", 16)
                if size == 0:
                    await reader.readuntil(b"\r\n")
                    break
                body.extend(await reader.readexactly(size))
                await reader.readexactly(2)
            return status, head, bytes(body)
        lengths = grouped.get("content-length")
        if lengths:
            return status, head, await reader.readexactly(int(lengths[0]))
        return status, head, await reader.read()

    def _record(
        self,
        operation: str,
        method: str,
        target: str,
        bodyless: bool,
        status: int,
        grouped: dict[str, list[str]],
        body: bytes,
        request_headers: dict[str, list[str]],
        request_body: bytes,
    ) -> dict[str, object]:
        """One bounded, in-memory record: presence and identity, never a raw value."""

        try:
            parsed = json.loads(body.decode("utf-8")) if body else None
        except (UnicodeDecodeError, json.JSONDecodeError):
            parsed = None
        document = parsed if isinstance(parsed, dict) else {}
        return {
            "operation": operation,
            "method": method,
            "target": target,
            "bodyless": bodyless,
            "status": status,
            #: The caller's own idempotency key is an identity of the request, kept here so an
            #: identical replay can be compared in memory. It is never written anywhere else.
            "startKey": request_headers.get("idempotency-key", [None])[0],
            #: The caller's own message identity, as *its own request* named it — in the body of a
            #: fresh send, or in the path of a bodyless retry. It is a different identifier from the
            #: server's ``messageId`` of the answer, and both are compared in memory only.
            "clientMessageId": self._request_message_id(operation, target, request_body),
            "requestId": grouped.get("x-request-id", [None])[0],
            "location": grouped.get("location", [None])[0],
            "cacheControl": grouped.get("cache-control", [None])[0],
            "contentType": grouped.get("content-type", [None])[0],
            "conversationId": document.get("conversationId"),
            "messageId": document.get("messageId"),
            "createdAt": document.get("createdAt"),
            "acceptedAt": document.get("acceptedAt"),
            "receiptStatus": document.get("status"),
            "outcome": document.get("outcome"),
            "challengeId": document.get("challengeId"),
            "submissionId": document.get("submissionId"),
            "messages": len(document["messages"]) if isinstance(document.get("messages"), list) else None,
        }

    @staticmethod
    def _request_message_id(operation: str, target: str, request_body: bytes) -> str | None:
        """The caller message identity one request named, from its body or its retry path."""

        if operation not in RECEIPT_OPERATIONS:
            return None
        if request_body:
            try:
                parsed = json.loads(request_body.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                parsed = None
            if isinstance(parsed, dict) and is_uuid(parsed.get("clientMessageId")):
                return parsed["clientMessageId"]
        match = _RETRY_PATH.search(target)
        if match is not None and is_uuid(match.group(1)):
            return match.group(1)
        return None

    @staticmethod
    def _remember(into: list[str], issue: str) -> None:
        if len(into) < MAX_REPORTED_ISSUES:
            into.append(issue)

    # ------------------------------------------------------------------ the lane's own reading

    def count(self, operation: str) -> int:
        return sum(1 for record in self.records if record["operation"] == operation)

    def carrying_a_body(self, operation: str) -> int:
        return sum(
            1 for record in self.records
            if record["operation"] == operation and record["bodyless"] is False
        )

    def bodyless(self, operation: str) -> int:
        return sum(
            1 for record in self.records
            if record["operation"] == operation and record["bodyless"] is True
        )

    def answers(self, operation: str) -> list[dict[str, object]]:
        return [record for record in self.records if record["operation"] == operation]

    def receipt(self) -> dict[str, object] | None:
        """The two identities of the one completed message receipt this walk ended on.

        A message is admitted once and, after a loss, recovered bodylessly under the same caller
        identity, so every completed receipt of this walk names the same caller ``clientMessageId``
        and answers with the same server ``messageId``. The two are different identifiers of the two
        sides of the boundary — the journal keeps the caller's, the console script prints the
        server's — so they are reported together, and only ever in memory.
        """

        completed = [
            record
            for record in self.records
            if record["operation"] in RECEIPT_OPERATIONS and record["status"] == 202
        ]
        if not completed:
            return None
        return {
            "clientMessageId": completed[-1]["clientMessageId"],
            "messageId": completed[-1]["messageId"],
            "count": len(completed),
            "agrees": all(
                record["clientMessageId"] == completed[0]["clientMessageId"]
                and record["messageId"] == completed[0]["messageId"]
                for record in completed
            ),
        }


class Case:
    """One invocation's scenario, driven through the installed console script."""

    def __init__(self, config: dict[str, object], channel: Channel, contract: wire_oracle.WireContract) -> None:
        self._config = config
        self._channel = channel
        self._contract = contract
        self._scenario = _text(config, "scenario")
        if self._scenario not in SCENARIOS:
            raise CliError("the config names no scenario of this lane")
        origin, upstream = _loopback_origin(_text(config, "baseUrl"))
        self._upstream = upstream
        self._token = _text(config, "token")
        self._subject = _text(config, "subject")
        self._message_text = _text(config, "messageText")
        self._code = _text(config, "verificationCode")
        self._relay_port = int(_number(config, "relayPort"))
        self._relay: Relay | None = None

    # ------------------------------------------------------------------ setup

    def _resolve_console(self) -> Path:
        """The actual installed console entry: the absolute sibling of this interpreter."""

        interpreter = Path(sys.executable)
        console = interpreter.parent / CONSOLE_NAME
        self._channel.check(
            "the console entry is the absolute sibling of the installed interpreter",
            console.exists() and console.is_absolute() and console.parent == interpreter.parent,
            f"path={CONSOLE_NAME}",
        )
        self._channel.check(
            "the console entry is a regular executable file of the installation",
            console.is_file() and (console.stat().st_mode & 0o111) != 0,
            "entry",
        )
        resolved = console.resolve()
        self._channel.check(
            "the console entry is outside this checkout",
            not str(resolved).startswith(str(_REPO_ROOT) + "/"),
            "entry",
        )
        return resolved

    def _resolve_example(self) -> Path:
        """The packaged example the wheel ships, at the path its own installation puts it."""

        import teekirol_conversations

        package = Path(teekirol_conversations.__file__).resolve().parent
        example = package.joinpath(*EXAMPLE_RESOURCE)
        self._channel.check(
            "the installed distribution ships the packaged example resource",
            example.is_file(),
            "resource",
        )
        self._channel.check(
            "the packaged example is resolved outside this checkout",
            not str(example).startswith(str(_REPO_ROOT) + "/"),
            "resource",
        )
        self._channel.note(f"example_sha256={hashlib.sha256(example.read_bytes()).hexdigest()[:12]}")
        return example

    # ------------------------------------------------------------------ the two scenarios

    async def run(self) -> dict[str, object]:
        drop = DROP_TARGETS.get(self._scenario)
        relay = Relay(self._contract, self._upstream, self._relay_port, drop)
        self._relay = relay
        await relay.start()
        self._channel.check(
            "the caller relay bound its own literal loopback port",
            relay.bound == self._relay_port,
            f"port={relay.bound}",
        )
        try:
            if self._scenario == "example":
                result = await self._run_example(self._resolve_example())
            elif self._scenario == "node-quickstart":
                result = await self._observe_node_quickstart()
            else:
                result = await self._run_journaled(self._resolve_console())
        finally:
            await relay.close()
        self._judge()
        return result

    async def _observe_node_quickstart(self) -> dict[str, object]:
        """The ordinary Node quickstart, relayed with no drop and judged as a fixture observer.

        Nothing is invoked here: the caller is the checked-in offline helper, which the parent runs on
        the packed tarball it was given, and which installs that package and runs the quickstart its
        own installation exposes. What this process does is exactly what it does for every other
        scenario — forward each request unchanged, read every complete answer, judge it with the
        installed contract's oracle, and hand it back — with no answer dropped at all. The walk ends
        where the quickstart's own documented end is: the verified page it read.
        """

        relay = self._relay
        assert relay is not None
        self._channel.emit({"type": "ready", "port": relay.bound})
        try:
            await asyncio.wait_for(relay.page_seen.wait(), timeout=NODE_PAGE_BOUND_SECONDS)
        except asyncio.TimeoutError:
            self._channel.check(
                "the ordinary Node quickstart read its verified page through the relay",
                False,
                "timeout",
            )
            return {"conversationId": None}
        starts = relay.answers("startConversation")
        pages = [record for record in relay.answers("listMessages") if record.get("status") == 200]
        self._channel.check(
            "the ordinary Node quickstart read its verified page through the relay",
            len(pages) == 1 and int(pages[0].get("messages") or 0) >= VERIFIED_PAGE_MESSAGES,
            f"pages={len(pages)}",
        )
        self._channel.check(
            "the quickstart started exactly one conversation through the relay",
            len(starts) == 1 and is_uuid(starts[0].get("conversationId")),
            f"starts={len(starts)}",
        )
        self._channel.check(
            "the quickstart admitted one message and submitted one proof",
            relay.carrying_a_body("sendMessage") == 1
            and relay.carrying_a_body("submitVerification") == 1,
            f"sends={relay.carrying_a_body('sendMessage')}",
        )
        self._channel.check(
            "no answer was dropped in this scenario",
            relay.drop_count == 0 and relay.dropped is None,
            f"drops={relay.drop_count}",
        )
        return {"conversationId": starts[-1].get("conversationId") if starts else None}

    async def _run_journaled(self, console: Path) -> dict[str, object]:
        relay = self._relay
        assert relay is not None
        directory = Path(tempfile.mkdtemp(prefix="conversations-cli-"))
        journal = directory / "attempt.json"
        phase = LOST_PHASE[self._scenario]

        first_input = {
            "lost-start": b"",
            "lost-send": f"{self._message_text}\n".encode(),
            "lost-proof": f"{self._message_text}\n{self._code}\n".encode(),
        }[self._scenario]
        first = await self._console(console, "--state", journal, first_input)
        self._channel.check(
            "the interrupted invocation exits 75 as ambiguous or paused work",
            first["exit"] == 75,
            f"exit={first['exit']}",
        )
        self._check_capture("the first invocation", first)
        first_journal = self._check_journal(journal, phase, relay)
        self._channel.check(
            "exactly one completed answer was dropped at the caller boundary",
            relay.drop_count == 1 and relay.dropped is not None,
            f"drops={relay.drop_count}",
        )
        dropped = relay.dropped or {}
        target = DROP_TARGETS[self._scenario]
        self._channel.check(
            "the dropped answer was the declared successful operation and status",
            (dropped.get("operation"), dropped.get("status")) == target,
            f"answer={dropped.get('operation')}:{dropped.get('status')}",
        )

        second_input = {
            "lost-start": f"{self._message_text}\n{self._code}\n".encode(),
            "lost-send": f"{self._code}\n".encode(),
            "lost-proof": b"",
        }[self._scenario]
        second = await self._console(console, "--resume", journal, second_input)
        self._channel.check(
            "the resumed invocation exits 0 on a verified page",
            second["exit"] == 0,
            f"exit={second['exit']}",
        )
        self._channel.check(
            "the resume ran in a new console process",
            second["pid"] != first["pid"],
            "process",
        )
        self._check_capture("the resumed invocation", second)
        report = self._report(second["stdout"])
        self._channel.check(
            "the resumed invocation reports the documented lines only",
            report["unexpected"] == 0,
            f"lines={report['unexpected']}",
        )
        self._channel.check(
            "the resumed invocation read a verified page",
            report["messages"] is not None and report["messages"] >= 2,
            f"messages={report['messages']}",
        )
        self._channel.check(
            "the resumed invocation requested no adviser handoff",
            report["handoff"] is None and report["slug"] is None,
            "handoff",
        )
        final = self._check_journal(journal, "read", relay)
        self._channel.check(
            "the settled journal keeps the conversation and the message and no proof pair",
            is_uuid(final.get("c"))
            and is_uuid(final.get("m"))
            and final.get("h") is None
            and final.get("s") is None,
            "journal",
        )
        receipt = relay.receipt()
        self._channel.check(
            "the settled journal keeps the caller identity of the one completed receipt",
            receipt is not None
            and receipt["count"] >= 1
            and receipt["agrees"] is True
            and is_uuid(final.get("m"))
            and final.get("m") == receipt["clientMessageId"],
            "journal",
        )
        self._channel.check(
            "any receipt the console printed names the server identity of that same receipt",
            report["receipt"] is None
            or (receipt is not None and report["receipt"] == receipt["messageId"]),
            "receipt",
        )
        self._channel.check(
            "the settled journal keeps exactly the conversation the console reported",
            report["conversation"] is None or report["conversation"] == final.get("c"),
            "journal",
        )
        self._compare_recovery(relay, dropped, first_journal)
        return {"conversationId": final.get("c")}

    async def _run_example(self, example: Path) -> dict[str, object]:
        relay = self._relay
        assert relay is not None
        protected = f"{self._message_text}\n{self._code}\n".encode()
        #: The resource as this installation runs it: its own ``#!`` line would resolve ``python3``
        #: through whatever ``PATH`` the invoker had — a different interpreter, without the SDK —
        #: so the example is executed by the very interpreter this distribution was installed into,
        #: in isolated mode, and still given no argument of its own. The packaged path itself, its
        #: size and its digest were already observed above.
        command = [sys.executable, "-I", str(example)]
        self._channel.check(
            "the example is run by this installation's interpreter in isolated mode, with no argument",
            len(command) == 3
            and Path(command[0]).is_absolute()
            and Path(command[0]).resolve() == Path(sys.executable).resolve()
            and command[1] == "-I"
            and command[2] == str(example),
            "command",
        )
        outcome = await self._spawn(command, protected, label="example", extra_args_check=True)
        self._channel.check(
            "the packaged example completes against the mounted fixture",
            outcome["exit"] == 0,
            f"exit={outcome['exit']}",
        )
        self._check_capture("the packaged example", outcome)
        report = self._report(outcome["stdout"])
        self._channel.check(
            "the example reports the documented lines only",
            report["unexpected"] == 0,
            f"lines={report['unexpected']}",
        )
        self._channel.check(
            "the example read a verified page after one proof",
            report["messages"] is not None and report["messages"] >= 2 and report["outcome"] == "verified",
            f"messages={report['messages']}",
        )
        self._channel.check(
            "the example starts the conversation the relay answered",
            report["conversation"] is not None
            and report["conversation"] == (relay.answers("startConversation") or [{}])[0].get("conversationId"),
            "conversation",
        )
        return {"conversationId": report["conversation"]}

    # ------------------------------------------------------------------ one console process

    async def _console(
        self, console: Path, mode: str, journal: Path, protected: bytes
    ) -> dict[str, object]:
        return await self._spawn(
            [str(console), mode, str(journal)], protected, label=mode, extra_args_check=True
        )

    async def _spawn(
        self,
        command: list[str],
        protected: bytes,
        *,
        label: str,
        extra_args_check: bool = False,
    ) -> dict[str, object]:
        """One console process: a fresh process, its configuration in the environment only."""

        relay = self._relay
        assert relay is not None
        if extra_args_check:
            self._channel.check(
                "the invocation carries no input in its arguments",
                all(
                    value not in command
                    for value in (self._message_text, self._code, self._token, self._subject)
                ),
                label,
            )
        environment = {
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "PYTHONDONTWRITEBYTECODE": "1",
            "TMPDIR": tempfile.gettempdir(),
            "TEEKIROL_URL": relay.origin,
            "TEEKIROL_TOKEN": self._token,
            "TEEKIROL_SUBJECT": self._subject,
        }
        process = await asyncio.create_subprocess_exec(
            *command,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=environment,
            cwd=tempfile.gettempdir(),
        )
        try:
            stdout, stderr = await asyncio.wait_for(
                process.communicate(protected), timeout=CONSOLE_BOUND_SECONDS
            )
        except asyncio.TimeoutError:
            process.kill()
            await process.wait()
            raise CliError(f"the {label} invocation did not finish inside its bound") from None
        return {
            "pid": process.pid,
            "exit": process.returncode,
            "stdout": _bounded(stdout.decode("utf-8", "replace")),
            "stderr": _bounded(stderr.decode("utf-8", "replace")),
        }

    # ------------------------------------------------------------------ the lane's readings

    def _protected(self) -> tuple[tuple[str, str, str], ...]:
        return (
            ("text", self._message_text, "substring"),
            ("code", self._code, "token"),
            ("bearer", self._token, "substring"),
            ("subject", self._subject, "substring"),
            ("dsn", "postgresql://", "substring"),
        )

    def _check_capture(self, label: str, outcome: dict[str, object]) -> None:
        for stream in ("stdout", "stderr"):
            found = _leaks(str(outcome[stream]), self._protected())
            self._channel.check(
                f"{label} kept no synthetic value on {stream}",
                found == [],
                f"{stream} leaks={len(found)}",
            )

    def _read_journal(self, journal: Path) -> tuple[int, dict[str, object]]:
        mode = journal.stat().st_mode & 0o777
        size = journal.stat().st_size
        self._channel.check(
            "the attempt journal is a private 0600 regular file within its bound",
            journal.is_file() and mode == 0o600 and 0 < size <= JOURNAL_LIMIT,
            f"mode={oct(mode)} bytes={size}",
        )
        raw = journal.read_bytes()
        found = _leaks(raw.decode("utf-8", "replace"), self._protected())
        self._channel.check(
            "the attempt journal persists no synthetic value",
            found == [],
            f"leaks={len(found)}",
        )
        document = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_object)
        if not isinstance(document, dict):
            raise CliError("the attempt journal is not one object")
        return mode, document

    def _check_journal(
        self, journal: Path, phase: str, relay: Relay
    ) -> dict[str, object]:
        _mode, document = self._read_journal(journal)
        keys = set(document)
        self._channel.check(
            "the journal holds only its closed key set, with no null field",
            keys <= JOURNAL_KEYS and all(value is not None for value in document.values()),
            f"keys={len(keys)}",
        )
        self._channel.check(
            "the journal declares the phase this scenario reached",
            document.get("phase") == phase,
            f"phase={document.get('phase')}",
        )
        self._channel.check(
            "the journal names the stable caller origin of this run",
            document.get("origin") == relay.origin,
            "origin",
        )
        self._channel.check(
            "the journal's start key is one canonical identifier",
            is_uuid(document.get("k")),
            "k",
        )
        identifiers = {key: document.get(key) for key in IDENTIFIER_KEYS}
        self._channel.check(
            "every identifier the journal keeps is canonical and was persisted before its call",
            all(value is None or is_uuid(value) for value in identifiers.values()),
            "identifiers",
        )
        shape = {
            "start": {"k"},
            "send": {"k", "c", "m"},
            "proof": {"k", "c", "m", "h", "s"},
            "read": {"k", "c", "m"},
        }[phase]
        self._channel.check(
            f"the journal's identities are exactly those of its declared phase ({phase})",
            {key for key, value in identifiers.items() if value is not None} == shape - {"k"},
            f"phase={phase}",
        )
        return document

    @staticmethod
    def _report(stdout: str) -> dict[str, object]:
        """Read the console script's documented report lines, and count anything else."""

        report: dict[str, object] = {
            "conversation": None,
            "receipt": None,
            "receiptStatus": None,
            "outcome": None,
            "messages": None,
            "handoff": None,
            "slug": None,
            "unexpected": 0,
        }
        for line in stdout.split("\n"):
            if line == "":
                continue
            for pattern in _REPORT_LINES:
                match = pattern.match(line)
                if match is None:
                    continue
                groups = match.groupdict()
                if "c" in groups:
                    report["conversation"] = groups["c"]
                elif "m" in groups:
                    report["receipt"] = groups["m"]
                    report["receiptStatus"] = groups["status"]
                elif "outcome" in groups:
                    report["outcome"] = groups["outcome"]
                elif "count" in groups:
                    report["messages"] = int(groups["count"])
                elif "handoff" in groups:
                    report["handoff"] = groups["handoff"]
                elif "slug" in groups:
                    report["slug"] = groups["slug"]
                break
            else:
                report["unexpected"] = int(report["unexpected"]) + 1
        return report

    def _judge(self) -> None:
        """Judge the whole walk at the caller boundary, and never a value of it."""

        relay = self._relay
        if relay is None:
            raise CliError("the caller relay was never started")
        self._channel.check(
            "every request the console script dispatched is a declared one",
            relay.request_issues == [],
            f"issues={len(relay.request_issues)}",
        )
        self._channel.check(
            "every answer matched its declared status, headers and schema",
            relay.response_issues == [],
            f"issues={len(relay.response_issues)}",
        )
        self._channel.check(
            "the console script requested no adviser handoff",
            relay.count(HANDOFF_OPERATION) == 0,
            f"handoffs={relay.count(HANDOFF_OPERATION)}",
        )
        self._channel.check(
            "exactly one message was admitted and never sent again with its text",
            relay.carrying_a_body("sendMessage") == 1,
            f"sends={relay.carrying_a_body('sendMessage')}",
        )
        self._channel.check(
            "exactly one proof was submitted and never sent again with its code",
            relay.carrying_a_body("submitVerification") == 1,
            f"proofs={relay.carrying_a_body('submitVerification')}",
        )
        self._channel.check(
            "every recovery after a loss was bodyless",
            relay.carrying_a_body("retryMessage") == 0
            and relay.carrying_a_body("retryVerification") == 0,
            "recovery",
        )
        self._channel.check(
            "the walk read its verified page exactly once",
            relay.count("listMessages") == 1,
            f"pages={relay.count('listMessages')}",
        )
        self._channel.note(
            "operations="
            + ",".join(
                f"{name}:{relay.count(name)}"
                for name in (
                    "startConversation",
                    "sendMessage",
                    "retryMessage",
                    "submitVerification",
                    "retryVerification",
                    "getConversation",
                    "listMessages",
                )
            )
        )

    def _compare_recovery(
        self, relay: Relay, dropped: dict[str, object], before: dict[str, object]
    ) -> None:
        """The exact replay: the same identities after the loss, and no second work."""

        if self._scenario == "lost-start":
            answers = relay.answers("startConversation")
            self._channel.check(
                "the identical start key was repeated once and replayed once",
                len(answers) == 2 and relay.answers("startConversation")[0]["status"] == 201,
                f"starts={len(answers)}",
            )
            self._channel.check(
                "the replay repeated the identical start key the journal kept",
                len(answers) == 2
                and is_uuid(before.get("k"))
                and answers[0]["startKey"] == before.get("k")
                and answers[1]["startKey"] == before.get("k"),
                "replay",
            )
            self._channel.check(
                "the replay answered the same conversation, instant and canonical location",
                len(answers) == 2
                and answers[0]["conversationId"] == answers[1]["conversationId"]
                and answers[0]["createdAt"] == answers[1]["createdAt"]
                and answers[0]["location"] == answers[1]["location"],
                "replay",
            )
            self._channel.check(
                "the replay carried a new request identity of its own",
                len(answers) == 2 and answers[0]["requestId"] != answers[1]["requestId"],
                "replay",
            )
            self._channel.note(f"conversation_sha256={digest(answers[-1]['conversationId'])}")
            return
        if self._scenario == "lost-send":
            retries = relay.answers("retryMessage")
            self._channel.check(
                "the saved message was recovered by exactly one bodyless retry",
                len(retries) == 1 and retries[0]["bodyless"] is True,
                f"retries={len(retries)}",
            )
            self._channel.check(
                "the retry returned the receipt the dropped answer carried",
                len(retries) == 1
                and retries[0]["messageId"] == dropped.get("messageId")
                and retries[0]["acceptedAt"] == dropped.get("acceptedAt")
                and retries[0]["receiptStatus"] == dropped.get("receiptStatus"),
                "receipt",
            )
            return
        retries = relay.answers("retryVerification")
        self._channel.check(
            "the saved submission pair was recovered by exactly one bodyless retry",
            len(retries) == 1 and retries[0]["bodyless"] is True,
            f"retries={len(retries)}",
        )
        self._channel.check(
            "the retry returned the same verdict under the same challenge and submission",
            len(retries) == 1
            and retries[0]["outcome"] == dropped.get("outcome")
            and retries[0]["challengeId"] == dropped.get("challengeId")
            and retries[0]["submissionId"] == dropped.get("submissionId"),
            "verdict",
        )
        self._channel.check(
            "the recovered verdict carries a request identity of its own",
            len(retries) == 1 and retries[0]["requestId"] != dropped.get("requestId"),
            "verdict",
        )


def _unique_object(pairs: list[tuple[str, object]]) -> dict[str, object]:
    """One object, refusing a repeated key instead of keeping the last one."""

    document: dict[str, object] = {}
    for key, value in pairs:
        if key in document:
            raise CliError("the attempt journal spells one key twice")
        document[key] = value
    return document


def _text(config: dict[str, object], key: str) -> str:
    value = config.get(key)
    if not isinstance(value, str) or value == "":
        raise CliError(f"the config names no {key}")
    return value


def _number(config: dict[str, object], key: str) -> float:
    value = config.get(key)
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
        raise CliError(f"the config names no {key}")
    return float(value)


def _loopback_origin(value: str) -> tuple[str, tuple[str, int]]:
    """The exact approved origin, accepted only as one literal loopback HTTP origin."""

    match = re.fullmatch(r"http://(127\.0\.0\.1|\[::1\]):([0-9]{2,5})", value)
    if match is None:
        raise CliError("the config names no literal loopback origin")
    host = match.group(1).strip("[]")
    port = int(match.group(2))
    if not 0 < port <= 65_535:
        raise CliError("the config names no port a process may reach")
    return value, (host, port)


async def main() -> int:
    channel = Channel(sys.stdin, sys.stdout)
    try:
        line = sys.stdin.readline()
        if line == "":
            raise CliError("the config never arrived")
        config = json.loads(line)
        if not isinstance(config, dict):
            raise CliError("the config is not one object")
        document, contract_digest = wire_oracle.load_accepted_contract(
            _REPO_ROOT, _text(config, "contractSha256")
        )
        channel.check(
            "the artifact this case reads is the accepted revision the parent measured", True
        )
        channel.note(f"contract_sha256={contract_digest}")
        case = Case(config, channel, wire_oracle.WireContract(document))
        result = await case.run()
    except Exception as error:  # noqa: BLE001 - the bounded failure is the only report
        channel.emit({"type": "failed", "reason": type(error).__name__})
        return 1
    channel.emit({"type": "done", "status": "ok", "conversationId": result.get("conversationId")})
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
