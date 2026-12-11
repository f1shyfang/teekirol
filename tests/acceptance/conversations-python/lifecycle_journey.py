"""The opt-in ordinary mounted journey, driven by the installed Python client.

This child is the Python half of the lifecycle seam the checked-in HTTP fixture
driver owns. The driver starts the compiled application, its deterministic
assistant, the offline provisioner and the provider ledger, exactly as it does for
its own lanes; this child then walks one ordinary mounted case over the *installed*
distribution and hands the observations it cannot take itself back to its parent
over the private pipe pair it was started with.

Three things are deliberate:

* the client is the real installed one, over a real HTTPX transport that reaches a
  real loopback listener. The transport is wrapped, not replaced: every request is
  forwarded unchanged, the complete response is read, and only then is it handed
  to the client — or, on the one lane that declares a loss, dropped by raising an
  HTTPX transport error after the server's own ``201``/``202``/``200`` was really
  consumed. That is what a caller-side completion loss looks like from inside the
  call;
* every answer is judged twice at that entry point, before the client can project it
  and before any answer can be lost. The reading is :mod:`wire_oracle`, which reads
  the artifact this installation itself ships — at the resource path its own
  distribution puts it — verifies those bytes against the hand-written accepted pin
  and the digest its parent measured, and then decides with the *same* strict,
  closed-keyword oracle the phase 6 contract group tests. A status, a required
  header, a body, a nullable member or an error code outside the artifact's
  declaration is an issue the lane reports;
* the child owns no database, no DSN, no credential store and no process. What it
  needs restarted it asks its parent for, as one JSON line on stdout, and it blocks
  until that parent answers with one JSON line on stdin: one request carries the
  identifiers of the receipt it still holds, and the parent's selection, comparison,
  stop and restart are one action on that single request.

Its own configuration arrives the same way, as the single JSON line it reads from
stdin before it does anything: origin, credential, subject, caller-chosen
identities, synthetic text, the one verification code, the trusted appointment
facts, the guarded adviser-request copy, and the digest of the installed artifact the
parent measured. The contract itself does not travel. Nothing is a command-line
argument, nothing is printed, and no line it writes carries a token, a subject, a
text, a proof, a cursor or a DSN — only bounded names, counts, digests and booleans,
all of which its parent decides how to report.

The eight rows below are the whole journey, in order:

 1. a lost start, recovered with the identical key,
 2. a first send whose ``202`` is lost; one restart request makes the parent take
    that read-only scoped observation of the occupied turn and, only when every
    equality flag holds, stop the compiled process and start the same stores and
    authority again, and the exact bodyless receipt retry is the only recovery,
 3. the challenge, a page refused before the proof, the proof whose ``200`` is
    lost, its exact bodyless retry, and the verified held reply to the ordinary
    appointment utterance,
 4. the genuine cursor walk, one message at a time, to its null end, against the
    committed visibility order,
 5. a second turn whose guarded reply is the adviser request, and the explicit
    handoff replayed twice,
 6. an ordinary second subject of the same credential, for whom nothing exists,
 7. three raw page queries the client refuses locally, asked of the mounted route with
    raw HTTPX requests, so the wire grammar's own ``400`` answers are read from the wire.

Anything that fails ends the process with a nonzero status and one bounded failure
line; a parent that stops answering is a failure too, because a blocked child would
otherwise wait forever.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import sys
import time
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from typing import Any, Final

#: With ``-I`` the interpreter prepends nothing, so the reference modules beside this
#: file are named explicitly instead of being found by accident.
sys.path.insert(0, str(Path(__file__).resolve().parent))

#: The checkout this adapter belongs to. Only its hand-written accepted pin is read
#: from it — never the contract, which is read out of the installed distribution.
_REPO_ROOT: Final[Path] = Path(__file__).resolve().parents[3]

import httpx

import wire_oracle
from teekirol_conversations import (
    ConversationsClient,
    ConversationsError,
    ConversationsNetworkError,
)

#: One canonical hyphenated UUID, the spelling every identifier of this surface uses.
UUID: Final[re.Pattern[str]] = re.compile(
    r"\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z"
)

#: The published base path, and the two suffixes this journey builds itself.
BASE_PATH: Final[str] = "/v1/conversations"

#: The three roles the artifact declares for a transcript member.
ROLES: Final[frozenset[str]] = frozenset({"customer", "assistant", "adviser"})

#: How many continued pages the genuine walk may take before it gives up.
MAX_WALK_STEPS: Final[int] = 24

#: How many issues one lane may report; the rest are dropped so a line stays bounded.
MAX_REPORTED_ISSUES: Final[int] = 8

#: The three raw page queries the wire grammar itself refuses, and the code each owes.
#:
#: They are the right-hand sides of a page query and nothing else: one escape whose two digits are
#: not hexadecimal, one escape whose UTF-8 sequence is invalid, and one syntactically valid value
#: outside the cursor's alphabet. No client can send them — it refuses first — so they are asked of
#: the mounted route directly. The label is the bounded name a report may carry; a suffix, a target
#: and anything the server answers with are never printed.
RAW_PAGE_REFUSALS: Final[tuple[tuple[str, str, str], ...]] = (
    ("bad_escape", "limit=%G1", "invalid_request"),
    ("invalid_utf8", "cursor=%C3", "invalid_request"),
    ("non_token_cursor", "cursor=A%20B", "invalid_cursor"),
)


class JourneyError(RuntimeError):
    """The journey cannot continue as it is written."""


def digest(value: object) -> str:
    """One bounded, non-reversible label for a value this process never prints."""

    return hashlib.sha256(str(value).encode("utf-8")).hexdigest()[:12]


def is_instant(value: object) -> bool:
    """True when one string reads as an offset-bearing RFC 3339 instant."""

    if not isinstance(value, str) or not value:
        return False
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return False
    return parsed.tzinfo is not None


def is_uuid(value: object) -> bool:
    return isinstance(value, str) and UUID.match(value) is not None


class Channel:
    """The private JSON-lines pipe to the parent that owns the lifecycle."""

    def __init__(self, reader: Any, writer: Any) -> None:
        self._reader = reader
        self._writer = writer
        self._counter = 0

    def emit(self, document: dict[str, object]) -> None:
        self._writer.write(json.dumps(document, separators=(",", ":")) + "\n")
        self._writer.flush()

    def check(self, name: str, ok: bool, detail: str = "") -> None:
        """Report one assertion, named and bounded, for the parent to record."""

        self.emit(
            {
                "type": "check",
                "name": name,
                "ok": bool(ok),
                "detail": "" if ok else str(detail)[:160],
            }
        )

    def note(self, text: str) -> None:
        """One bounded progress line: a count, a name or a digest, never a value."""

        self.emit({"type": "note", "text": str(text)[:160]})

    def ask(self, kind: str, **payload: object) -> dict[str, object]:
        """Request one parent-side action and block for its single answer."""

        self._counter += 1
        self.emit({"type": kind, "id": self._counter, **payload})
        line = self._reader.readline()
        if line == "":
            raise JourneyError("the parent closed the pipe instead of answering")
        try:
            answer = json.loads(line)
        except json.JSONDecodeError as error:
            raise JourneyError("the parent answered something that is not JSON") from error
        if (
            not isinstance(answer, dict)
            or answer.get("type") != "reply"
            or answer.get("id") != self._counter
        ):
            raise JourneyError("the parent answered a different request")
        return answer


class ObservingTransport(httpx.AsyncBaseTransport):
    """A real loopback transport that reads, judges and only then returns an answer.

    Its wrapper is the whole point: the complete response is consumed here, at the
    transport entry, so the contract reading below sees exactly the bytes the server
    sent, before the client classifies them and before any lane can discard them.
    """

    def __init__(
        self,
        label: str,
        contract: wire_oracle.WireContract,
        *,
        drop: tuple[str, int] | None = None,
    ) -> None:
        self._label = label
        self._contract = contract
        self._inner = httpx.AsyncHTTPTransport(verify=True, trust_env=False, retries=0)
        self._drop = drop
        self.records: list[dict[str, object]] = []
        self.request_issues: list[str] = []
        self.response_issues: list[str] = []
        self.dropped: dict[str, object] | None = None

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        raw_target = request.url.raw_path.decode("ascii", "strict")
        operation = self._contract.classify(str(request.method), raw_target)
        bodyless = len(request.content) == 0
        for issue in self._contract.check_request(operation, raw_target, len(request.content)):
            self._remember(self.request_issues, f"{operation}:{issue}")
        response = await self._inner.handle_async_request(request)
        try:
            await response.aread()
        except BaseException:
            await response.aclose()
            raise
        headers = _header_values(response.headers.multi_items())
        try:
            body: object = json.loads(response.content.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            body = None
        record: dict[str, object] = {
            "lane": self._label,
            "operation": operation,
            "method": str(request.method),
            "target": raw_target,
            "bodyless": bodyless,
            "status": response.status_code,
            "request_id": response.headers.get("x-request-id"),
            "location": response.headers.get("location"),
            "cache_control": response.headers.get("cache-control"),
            "content_type": response.headers.get("content-type"),
            "headers": headers,
            "body": body,
        }
        for issue in self._contract.check_response(
            operation, response.status_code, headers, response.content
        ):
            self._remember(self.response_issues, f"{operation}:{issue}")
        self.records.append(record)
        if self._drop is not None and (operation, response.status_code) == self._drop:
            # The server already committed this answer and it has been read in full;
            # what the caller receives is the ordinary transport failure of a lost
            # completion, and the same operation is never retried with its body.
            self._drop = None
            self.dropped = record
            await response.aclose()
            raise httpx.ReadError("the completed answer was dropped in the caller lane")
        return response

    async def aclose(self) -> None:
        await self._inner.aclose()

    @staticmethod
    def _remember(into: list[str], issue: str) -> None:
        if len(into) < MAX_REPORTED_ISSUES:
            into.append(issue)


def _header_values(items: list[tuple[str, str]]) -> dict[str, list[str]]:
    """Group the raw header pairs by their case-insensitive name, keeping every value."""

    grouped: dict[str, list[str]] = {}
    for name, value in items:
        grouped.setdefault(name.lower(), []).append(value)
    return grouped


def _body(record: dict[str, object]) -> dict[str, object]:
    """The parsed body of one observed answer, or an empty mapping."""

    body = record.get("body")
    return body if isinstance(body, dict) else {}


class Lane:
    """One entered client and the transport that observed everything it sent."""

    def __init__(self, label: str, client: ConversationsClient, transport: ObservingTransport) -> None:
        self.label = label
        self.client = client
        self.transport = transport

    @property
    def records(self) -> list[dict[str, object]]:
        return self.transport.records

    @property
    def dropped(self) -> dict[str, object]:
        return self.transport.dropped or {}


class Journey:
    """One ordinary mounted case of the installed Python client."""

    def __init__(
        self, config: dict[str, object], channel: Channel, contract: wire_oracle.WireContract
    ) -> None:
        self._channel = channel
        self._config = config
        self.base_url = _text(config, "baseUrl")
        if not self.base_url.startswith("http://127.0.0.1:"):
            raise JourneyError("the origin is not the checked literal loopback surface")
        self.token = _text(config, "token")
        self.subject = _text(config, "subject")
        self.other_subject = _text(config, "otherSubject")
        self.start_key = _text(config, "startKey")
        self.first_message = _text(config, "m1")
        self.second_message = _text(config, "m2")
        self.submission = _text(config, "submission")
        self.first_text = _text(config, "m1Text")
        self.second_text = _text(config, "m2Text")
        self.code = _text(config, "code")
        self.handoff_reply = _text(config, "handoffReply")
        facts = config.get("expectedFacts")
        if not isinstance(facts, list) or not facts or not all(
            isinstance(fact, str) and fact for fact in facts
        ):
            raise JourneyError("the config names no expected appointment facts")
        self.expected_facts = tuple(str(fact) for fact in facts)
        self.contract = contract
        self.request_timeout = _number(config, "requestTimeoutSeconds")
        self.poll_seconds = _number(config, "pollSeconds")
        self.poll_interval = _number(config, "pollIntervalSeconds")
        self.lanes: list[Lane] = []
        self.conversation_id: str | None = None

    # ------------------------------------------------------------------ plumbing

    @asynccontextmanager
    async def lane(
        self,
        label: str,
        *,
        subject: str | None = None,
        drop: tuple[str, int] | None = None,
    ) -> Any:
        transport = ObservingTransport(label, self.contract, drop=drop)
        client = ConversationsClient(
            base_url=self.base_url,
            token=self.token,
            subject=subject if subject is not None else self.subject,
            timeout=self.request_timeout,
            _transport=transport,
        )
        lane = Lane(label, client, transport)
        self.lanes.append(lane)
        async with client:
            yield lane

    async def poll(self, description: str, attempt: Any) -> Any:
        """Repeat one read until it settles, bounded in time and interval."""

        deadline = time.monotonic() + self.poll_seconds
        while True:
            try:
                answer = await attempt()
            except ConversationsNetworkError:
                raise
            except ConversationsError:
                answer = None
            if answer is not None:
                return answer
            if time.monotonic() >= deadline:
                raise JourneyError(description)
            await asyncio.sleep(self.poll_interval)

    def check(self, name: str, ok: bool, detail: str = "") -> None:
        self._channel.check(name, ok, detail)

    # -------------------------------------------------------------------- step 1

    async def lost_start(self) -> str:
        """A dropped ``201``, then the identical start key for the same conversation."""

        async with self.lane("start", drop=("startConversation", 201)) as lane:
            failure: ConversationsNetworkError | None = None
            try:
                await lane.client.start_conversation(idempotency_key=self.start_key)
            except ConversationsNetworkError as error:
                failure = error
            dropped = lane.dropped
            recovered = await lane.client.start_conversation(idempotency_key=self.start_key)

            self.check(
                "a dropped start answer is a network failure with a possibly committed write",
                failure is not None
                and failure.commit_unknown is True
                and failure.operation == "startConversation",
                failure.__class__.__name__ if failure is not None else "no_failure",
            )
            self.check(
                "the dropped start answer had already served 201",
                dropped.get("status") == 201,
                f"status={dropped.get('status', 'none')}",
            )
            conversation_id = recovered.conversation_id
            start = _body(dropped)
            self.check(
                "the identical start key recovers the same conversation",
                is_uuid(conversation_id) and conversation_id == start.get("conversationId"),
                digest(conversation_id),
            )
            self.check(
                "the recovered start is the same instant",
                isinstance(start.get("createdAt"), str)
                and recovered.created_at == start.get("createdAt"),
                digest(recovered.created_at),
            )
            self.check(
                "the start receipt carries its canonical Location",
                dropped.get("location") == f"{BASE_PATH}/{conversation_id}",
                digest(f"{dropped.get('location', '')}"),
            )
            self.check(
                "the start answer is never cached",
                dropped.get("cache_control") == "no-store",
                str(dropped.get("cache_control", "none")),
            )
            self.check(
                "the start and its replay are two requests",
                len(lane.records) == 2,
                f"requests={len(lane.records)}",
            )
            self.check(
                "the replayed start carries its own request id",
                len(lane.records) == 2
                and is_uuid(lane.records[0].get("request_id"))
                and is_uuid(lane.records[1].get("request_id"))
                and lane.records[0].get("request_id") != lane.records[1].get("request_id"),
                "request_ids",
            )
        return conversation_id

    # -------------------------------------------------------------------- step 2

    async def lost_send(self, conversation_id: str) -> dict[str, object]:
        """A dropped ``202`` for the first message, and the receipt its caller still holds."""

        async with self.lane("send", drop=("sendMessage", 202)) as lane:
            failure: ConversationsNetworkError | None = None
            try:
                await lane.client.send_message(
                    conversation_id=conversation_id,
                    client_message_id=self.first_message,
                    text=self.first_text,
                )
            except ConversationsNetworkError as error:
                failure = error
            dropped = lane.dropped
            self.check(
                "a dropped send answer is a network failure with a possibly committed write",
                failure is not None
                and failure.commit_unknown is True
                and failure.operation == "sendMessage",
                failure.__class__.__name__ if failure is not None else "no_failure",
            )
            self.check(
                "the dropped send answer had already served 202",
                dropped.get("status") == 202,
                f"status={dropped.get('status', 'none')}",
            )
            receipt = _body(dropped)
            self.check(
                "the receipt carries its five fields",
                receipt.get("conversationId") == conversation_id
                and receipt.get("clientMessageId") == self.first_message
                and is_uuid(receipt.get("messageId"))
                and is_instant(receipt.get("acceptedAt"))
                and receipt.get("status") == "accepted",
                f"digest={digest(receipt.get('messageId', ''))}",
            )
            self.check(
                "the send lane is that one body-carrying request",
                len(lane.records) == 1
                and lane.records[0].get("operation") == "sendMessage"
                and lane.records[0].get("bodyless") is False,
                ",".join(
                    f"{record.get('operation')}:{record.get('bodyless')}" for record in lane.records
                ),
            )

        return dropped

    async def restart_and_recover(
        self, conversation_id: str, dropped: dict[str, object]
    ) -> None:
        """One request: observe the held turn, then restart, then take the exact receipt retry.

        The observation and the stop are one parent-side action and not two commands: what goes on
        the pipe is a single restart request carrying the opaque identifiers of the receipt the
        dropped ``202`` was served for, and the parent selects and compares that one occupied row,
        requires its count and every equality flag, and only then stops the compiled process and
        starts the same stores and authority again. Nothing this child can do sits between the SQL
        sample and the stop.
        """

        receipt = _body(dropped)
        answer = self._channel.ask(
            "restart",
            scope="occupied_turn",
            conversationId=conversation_id,
            clientMessageId=self.first_message,
            messageId=receipt.get("messageId"),
            acceptedAt=receipt.get("acceptedAt"),
        )
        data = answer.get("data") if isinstance(answer.get("data"), dict) else {}
        self.check(
            "the admitted turn occupies exactly one row before the restart",
            answer.get("ok") is True and data.get("count") == 1,
            f"count={data.get('count', 'none')}",
        )
        self.check(
            "that row is the receipt this caller holds, at the same instant",
            data.get("messageIdMatches") is True and data.get("acceptedAtMatches") is True,
            "receipt",
        )
        self.check(
            "the receipt and its conversation name one accepted scope",
            data.get("acceptedState") is True
            and data.get("receiptPrincipalMatches") is True
            and data.get("conversationPrincipalMatches") is True
            and data.get("conversationCompanyMatches") is True,
            "scope",
        )
        if answer.get("ok") is not True:
            raise JourneyError("the parent could not restart the compiled process")
        async with self.lane("receipt-retry") as lane:
            recovered = await lane.client.retry_message(
                conversation_id=conversation_id, client_message_id=self.first_message
            )
            self.check(
                "the bodyless receipt retry across the restart answers the same message",
                recovered.message_id == receipt.get("messageId"),
                digest(recovered.message_id),
            )
            self.check(
                "the retried receipt keeps its admission instant",
                recovered.accepted_at == receipt.get("acceptedAt"),
                digest(recovered.accepted_at),
            )
            self.check(
                "the retried receipt still reports the admitted status",
                recovered.status == "accepted",
                str(recovered.status),
            )
            self.check(
                "the retry is its own bodyless operation, not another send",
                len(lane.records) == 1
                and lane.records[0].get("operation") == "retryMessage"
                and lane.records[0].get("bodyless") is True
                and lane.records[0].get("target")
                == f"{BASE_PATH}/{conversation_id}/messages/{self.first_message}/retry",
                ",".join(
                    f"{record.get('operation')}:{record.get('bodyless')}" for record in lane.records
                ),
            )
            self.check(
                "the retried answer is a request of its own",
                is_uuid(lane.records[0].get("request_id"))
                and lane.records[0].get("request_id") != dropped.get("request_id"),
                "request_id",
            )

    # -------------------------------------------------------------------- step 3

    async def challenge_and_locked_read(self, conversation_id: str) -> dict[str, object]:
        """Poll the challenge, then read a page that must still be refused."""

        async with self.lane("state") as lane:
            state = await self.poll(
                "the challenge to become answerable",
                self._answerable(lane.client, conversation_id),
            )
            challenge = state.challenge
            self.check(
                "the challenge is exposed while it is answerable",
                challenge is not None and is_uuid(challenge.challenge_id),
                "challenge",
            )
            self.check(
                "the challenge carries its own deadline",
                challenge is not None and is_instant(challenge.expires_at),
                "deadline",
            )
            self.check(
                "the pre-proof projection is not yet verified",
                state.access in {"locked", "empty"},
                str(state.access),
            )
        async with self.lane("locked-read") as lane:
            refusal: ConversationsError | None = None
            try:
                await lane.client.list_messages(conversation_id=conversation_id, limit=10)
            except ConversationsNetworkError:
                # A transport fault is not the refusal this step is about: it must not be read as one.
                raise
            except ConversationsError as error:
                refusal = error
            self.check(
                "a page is refused while the case is unproved, with the lock code",
                refusal is not None
                and refusal.status == 403
                and refusal.code == "verification_required",
                f"{getattr(refusal, 'status', 0)}:{getattr(refusal, 'code', 'no_failure')}",
            )
            self.check(
                "that refusal is one attributed read answer bearing a request id",
                len(lane.records) == 1
                and lane.records[0].get("operation") == "listMessages"
                and is_uuid(refusal.request_id if refusal is not None else None),
                "refusal",
            )
            body = lane.records[0].get("body") if lane.records else None
            self.check(
                "the refused read conveys no transcript",
                not isinstance(body, dict) or "messages" not in body,
                "transcript",
            )
        return {
            "challengeId": challenge.challenge_id if challenge is not None else "",
            "expiresAt": challenge.expires_at if challenge is not None else "",
        }

    def _answerable(self, client: ConversationsClient, conversation_id: str) -> Any:
        async def attempt() -> Any:
            state = await client.get_conversation(conversation_id=conversation_id)
            return state if state.challenge is not None else None

        return attempt

    async def proof(self, conversation_id: str, challenge: dict[str, object]) -> None:
        """A dropped ``200`` for the valid synthetic proof, and its exact retry."""

        challenge_id = str(challenge.get("challengeId", ""))
        async with self.lane("proof", drop=("submitVerification", 200)) as lane:
            failure: ConversationsNetworkError | None = None
            try:
                await lane.client.submit_verification(
                    conversation_id=conversation_id,
                    challenge_id=challenge_id,
                    submission_id=self.submission,
                    code=self.code,
                )
            except ConversationsNetworkError as error:
                failure = error
            dropped = lane.dropped
            self.check(
                "a dropped proof answer is a network failure with a possibly committed write",
                failure is not None
                and failure.commit_unknown is True
                and failure.operation == "submitVerification",
                failure.__class__.__name__ if failure is not None else "no_failure",
            )
            self.check(
                "the dropped proof answer had already served 200",
                dropped.get("status") == 200,
                f"status={dropped.get('status', 'none')}",
            )
        async with self.lane("proof-retry") as lane:
            recovered = await lane.client.retry_verification(
                conversation_id=conversation_id,
                challenge_id=challenge_id,
                submission_id=self.submission,
            )
            self.check(
                "the exact bodyless submission retry answers the same verdict",
                recovered.outcome == _body(dropped).get("outcome"),
                str(recovered.outcome),
            )
            self.check(
                "that verdict is a completed proof",
                recovered.outcome == "verified",
                str(recovered.outcome),
            )
            self.check(
                "the recovery is a second request, not the dropped answer",
                len(lane.records) == 1
                and is_uuid(lane.records[0].get("request_id"))
                and lane.records[0].get("request_id") != dropped.get("request_id"),
                "request_id",
            )
            self.check(
                "the proof lane is the submit and its own exact bodyless retry",
                len(lane.records) == 1
                and lane.records[0].get("operation") == "retryVerification"
                and lane.records[0].get("bodyless") is True
                and lane.records[0].get("target")
                == (
                    f"{BASE_PATH}/{conversation_id}/verification/{challenge_id}"
                    f"/submissions/{self.submission}/retry"
                ),
                digest(lane.records[0].get("target", "no_request")),
            )
        async with self.lane("verified-state") as lane:
            verified = await self.poll(
                "the case authority to be proved",
                self._verified(lane.client, conversation_id),
            )
            self.check(
                "the verified conversation reports its committed state",
                verified.verification_state == "verified",
                str(verified.verification_state),
            )
            self.check("a proved projection no longer exposes a challenge", verified.challenge is None)
            self.check("a proved projection claims no transfer yet", verified.handoff is None)

    def _verified(self, client: ConversationsClient, conversation_id: str) -> Any:
        async def attempt() -> Any:
            state = await client.get_conversation(conversation_id=conversation_id)
            return state if state.access == "verified" else None

        return attempt

    async def held_reply(self, conversation_id: str) -> list[Any]:
        """The first held turn's guarded final reply, awaited with its stored prompt."""

        async with self.lane("held") as lane:
            held = await self.poll(
                "the held turn to be answered",
                self._spoken(lane.client, conversation_id),
            )
            transcript, spoken = held
            self.check(
                "the first turn holds one admitted inbound",
                sum(1 for message in transcript if message.role == "customer") == 1,
                f"messages={len(transcript)}",
            )
            self.check(
                "the stored prompt and the guarded final reply are two different messages",
                len(spoken) >= 2 and spoken[0].message_id != spoken[-1].message_id,
                f"spoken={len(spoken)}",
            )
            self.check(
                "the guarded final reply is not the prompt it follows",
                digest(spoken[0].text) != digest(spoken[-1].text),
                "digest",
            )
            self.check(
                "every message the page reports is one of the three declared roles",
                all(message.role in ROLES for message in transcript),
                ",".join(sorted({str(message.role) for message in transcript})),
            )
            final_text = spoken[-1].text
            missing = [fact for fact in self.expected_facts if fact not in final_text]
            self.check(
                "the guarded reply states the configured appointment date, start time and zone",
                not missing,
                f"missing={len(missing)}",
            )
            self.check(
                "the guarded reply is not the placeholder for a booking it never read",
                "I can't look up booking details" not in final_text,
                digest(final_text),
            )
        return transcript

    def _spoken(self, client: ConversationsClient, conversation_id: str) -> Any:
        async def attempt() -> Any:
            page = await client.list_messages(conversation_id=conversation_id, limit=100)
            spoken = [message for message in page.messages if message.role != "customer"]
            return (list(page.messages), spoken) if len(spoken) >= 2 else None

        return attempt

    # -------------------------------------------------------------------- step 4

    async def walk(self, conversation_id: str, transcript: list[Any]) -> None:
        """The genuine cursor walk: one message at a time, to its null end."""

        async with self.lane("walk") as lane:
            first = await lane.client.list_messages(conversation_id=conversation_id, limit=1)
            self.check(
                "a bounded first page answers exactly its bound",
                len(first.messages) == 1,
                f"messages={len(first.messages)}",
            )
            self.check(
                "a bounded first page offers the continuation",
                isinstance(first.next_cursor, str) and first.next_cursor != "",
                f"next={first.next_cursor is not None}",
            )
            walked = list(first.messages)
            token = first.next_cursor
            steps = 0
            bound_issues = 0
            while isinstance(token, str) and token != "" and steps < MAX_WALK_STEPS:
                page = await lane.client.list_messages(conversation_id=conversation_id, cursor=token)
                if len(page.messages) != 1:
                    bound_issues += 1
                walked.extend(page.messages)
                token = page.next_cursor
                steps += 1
            self.check(
                "every continued page answers exactly the bound it continues",
                bound_issues == 0 and steps > 0,
                f"steps={steps} off={bound_issues}",
            )
            self.check(
                "the genuine token walk reaches its null end",
                token is None,
                f"end={type(token).__name__}",
            )
            walked_ids = [message.message_id for message in walked]
            self.check(
                "the walk reports each message once",
                len(set(walked_ids)) == len(walked_ids),
                f"messages={len(walked_ids)} unique={len(set(walked_ids))}",
            )
            self.check(
                "the walk reports exactly the transcript the single page reports",
                walked_ids == [message.message_id for message in transcript],
                f"walked={len(walked_ids)} page={len(transcript)}",
            )
        observation = self._channel.ask("observe", scope="visibility", conversationId=conversation_id)
        data = observation.get("data") if isinstance(observation.get("data"), dict) else {}
        committed = data.get("messageIds") if isinstance(data.get("messageIds"), list) else []
        self.check(
            "the walk is the ordered committed visibility of this conversation",
            observation.get("ok") is True and committed == walked_ids,
            f"committed={len(committed)} walked={len(walked_ids)}",
        )
        self.check(
            "every walked message is a committed member of this conversation",
            isinstance(data.get("count"), int) and data.get("count") == len(walked_ids) == len(committed),
            f"count={data.get('count', 'none')}",
        )

    # -------------------------------------------------------------------- step 5

    async def second_turn(self, conversation_id: str, transcript: list[Any]) -> None:
        """The second admitted turn, its adviser request, and the explicit handoff twice."""

        async with self.lane("second-send") as lane:
            second = await lane.client.send_message(
                conversation_id=conversation_id,
                client_message_id=self.second_message,
                text=self.second_text,
            )
            self.check(
                "the second message is admitted with its own receipt",
                second.status == "accepted"
                and second.client_message_id == self.second_message
                and is_uuid(second.message_id)
                and is_instant(second.accepted_at),
                digest(second.message_id),
            )
            admitted = [message for message in transcript if message.role == "customer"]
            self.check(
                "the second admission is a different message",
                len(admitted) == 1 and second.message_id != admitted[0].message_id,
                "message",
            )
        async with self.lane("requested") as lane:
            requested = await self.poll(
                "the second turn to be answered and its request queued",
                self._requested(lane.client, conversation_id, len(transcript)),
            )
            state, page = requested
            self.check(
                "the second turn reads its own verified projection",
                state.verification_state == "verified",
                str(state.verification_state),
            )
            self.check("the second turn keeps the verified case authority", state.access == "verified", str(state.access))
            self.check(
                "the advised request is in the queue, not claimed as a transfer",
                state.handoff is not None and state.handoff.status == "requested",
                "handoff",
            )
            self.check(
                "the guarded reply is the queue copy the row decided",
                digest(page.messages[-1].text) == digest(self.handoff_reply),
                digest(page.messages[-1].text),
            )
            self.check(
                "the second turn added its inbound and its guarded reply",
                len(page.messages) == len(transcript) + 2,
                f"messages={len(page.messages)}",
            )
            self.check(
                "the reply is the last thing said, after the customer turn it answers",
                page.messages[-1].role != "customer" and page.messages[-2].role == "customer",
                "order",
            )
        async with self.lane("handoff") as lane:
            replayed = await lane.client.request_handoff(conversation_id=conversation_id)
            self.check(
                "the explicit adviser request reads the request status",
                replayed.status == "requested",
                str(replayed.status),
            )
            replayed_again = await lane.client.request_handoff(conversation_id=conversation_id)
            self.check(
                "the explicit adviser request is idempotent",
                replayed_again.status == replayed.status,
                str(replayed_again.status),
            )
            self.check(
                "both explicit requests are attributed body-carrying operations",
                len(lane.records) == 2
                and all(record.get("operation") == "requestHandoff" for record in lane.records),
                ",".join(str(record.get("operation")) for record in lane.records),
            )
        async with self.lane("after-handoff") as lane:
            after = await lane.client.get_conversation(conversation_id=conversation_id)
            self.check(
                "the replayed request is the same one the turn wrote",
                after.handoff is not None and after.handoff.status == "requested",
                "handoff",
            )
            self.check(
                "the replayed request changed no verification state",
                after.verification_state == "verified",
                str(after.verification_state),
            )

    def _requested(self, client: ConversationsClient, conversation_id: str, before: int) -> Any:
        async def attempt() -> Any:
            state = await client.get_conversation(conversation_id=conversation_id)
            if state.handoff is None or state.handoff.status != "requested":
                return None
            page = await client.list_messages(conversation_id=conversation_id, limit=100)
            if len(page.messages) != before + 2:
                return None
            if page.messages[-1].role == "customer":
                return None
            return (state, page)

        return attempt

    # -------------------------------------------------------------------- step 6

    async def second_subject(self, conversation_id: str) -> None:
        """An ordinary second subject of the same credential, for whom nothing exists."""

        async with self.lane("second-subject", subject=self.other_subject) as lane:
            failures: list[ConversationsError | None] = []
            for call in (
                lambda: lane.client.get_conversation(conversation_id=conversation_id),
                lambda: lane.client.list_messages(conversation_id=conversation_id, limit=10),
                lambda: lane.client.request_handoff(conversation_id=conversation_id),
            ):
                try:
                    await call()
                    failures.append(None)
                except ConversationsNetworkError:
                    raise
                except ConversationsError as error:
                    failures.append(error)
            self.check(
                "another subject sees no conversation of this one",
                all(
                    error is not None and error.status == 404 and error.code == "not_found"
                    for error in failures
                ),
                ",".join(
                    f"{getattr(error, 'status', 'ok')}:{getattr(error, 'code', 'none')}"
                    for error in failures
                ),
            )
            self.check(
                "and every absence is a request-id-bearing answer",
                all(is_uuid(error.request_id if error is not None else None) for error in failures),
                "request_ids",
            )

    # -------------------------------------------------------------------- step 7

    async def raw_page_refusals(self, conversation_id: str) -> None:
        """The page queries no client can send, asked of the mounted route directly.

        The installed client refuses a query its own grammar cannot read before a transport is
        touched, so what it can never show is what the mounted route answers for one. These three
        are sent as raw HTTPX requests to the same literal loopback origin, with the same synthetic
        subject and credential this case already holds, and HTTPX keeps every escape exactly as it
        is written here. Each answer is read in full and judged by the same accepted contract the
        rest of this journey reads, so a status, a required header, a media type, a cache directive,
        a closed failure code or a body shape outside the declaration is an issue this step reports.
        Nothing of the answer is printed: only a bounded label, the status and the declared code.
        """

        origin = f"{self.base_url}{BASE_PATH}/{conversation_id}/messages?"
        headers = {
            "accept": "application/json",
            "authorization": f"Bearer {self.token}",
            "x-teekirol-subject": self.subject,
        }
        issues: list[str] = []
        async with httpx.AsyncClient(
            timeout=self.request_timeout,
            trust_env=False,
            follow_redirects=False,
            headers=headers,
        ) as raw:
            for label, suffix, code in RAW_PAGE_REFUSALS:
                answer = await raw.get(origin + suffix)
                await answer.aread()
                try:
                    body: object = json.loads(answer.content.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    body = None
                error = body.get("error") if isinstance(body, dict) else None
                read = error.get("code") if isinstance(error, dict) else None
                self.check(
                    f"the mounted route refuses the {label} page query as {code}",
                    answer.status_code == 400 and read == code,
                    f"{label}:{answer.status_code}:{code if read == code else 'unexpected_code'}",
                )
                issues.extend(
                    self.contract.check_response(
                        "listMessages",
                        answer.status_code,
                        _header_values(answer.headers.multi_items()),
                        answer.content,
                    )
                )
        self.check(
            "all three raw refusals are the declared answer of the accepted contract",
            not issues,
            ",".join(issues[:3]),
        )

    # ------------------------------------------------------------------ reporting

    def report_transport(self) -> None:
        """Every answer and every request, judged by the installed contract's own facts."""

        records = [record for lane in self.lanes for record in lane.records]
        request_issues = [issue for lane in self.lanes for issue in lane.transport.request_issues]
        response_issues = [issue for lane in self.lanes for issue in lane.transport.response_issues]
        seen = {str(record.get("operation")) for record in records}
        self.check(
            "every request the client made names one of the eight declared operations",
            seen <= set(self.contract.operation_names),
            ",".join(sorted(seen - set(self.contract.operation_names))),
        )
        self.check(
            "all eight declared operations were exercised",
            seen == set(self.contract.operation_names),
            f"seen={len(seen)}",
        )
        self.check(
            "every answer the client read carries a canonical request id",
            all(is_uuid(record.get("request_id")) for record in records),
            f"answers={len(records)}",
        )
        self.check(
            "every answer the client read is never cached",
            all(record.get("cache_control") == "no-store" for record in records),
            f"answers={len(records)}",
        )
        self.check(
            "every request was the prepared form the independent oracle reads",
            not request_issues,
            ",".join(request_issues[:3]),
        )
        self.check(
            "every answer satisfied its declared status, headers and error enum",
            not response_issues,
            ",".join(response_issues[:3]),
        )
        self._channel.note(f"requests={len(records)} lanes={len(self.lanes)}")

    # ----------------------------------------------------------------------- run

    async def run(self) -> dict[str, object]:
        self.conversation_id = await self.lost_start()
        dropped = await self.lost_send(self.conversation_id)
        await self.restart_and_recover(self.conversation_id, dropped)
        challenge = await self.challenge_and_locked_read(self.conversation_id)
        await self.proof(self.conversation_id, challenge)
        transcript = await self.held_reply(self.conversation_id)
        await self.walk(self.conversation_id, transcript)
        await self.second_turn(self.conversation_id, transcript)
        await self.second_subject(self.conversation_id)
        await self.raw_page_refusals(self.conversation_id)
        self.report_transport()
        return {"conversationId": self.conversation_id}


def _text(config: dict[str, object], key: str) -> str:
    value = config.get(key)
    if not isinstance(value, str) or value == "":
        raise JourneyError(f"the config names no {key}")
    return value


def _number(config: dict[str, object], key: str) -> float:
    value = config.get(key)
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
        raise JourneyError(f"the config names no {key}")
    return float(value)


async def main() -> int:
    channel = Channel(sys.stdin, sys.stdout)
    try:
        line = sys.stdin.readline()
        if line == "":
            raise JourneyError("the config never arrived")
        config = json.loads(line)
        if not isinstance(config, dict):
            raise JourneyError("the config is not one object")
        # The artifact is read out of this installation, at the resource path it ships, and it has to
        # be the revision the accepted pin names *and* the bytes the parent measured. Nothing here is
        # handed a second copy of the contract, so no expectation of this case can come from the
        # parent, from this checkout's working tree or from the client it is testing.
        document, contract_digest = wire_oracle.load_accepted_contract(
            _REPO_ROOT, _text(config, "contractSha256")
        )
        channel.check(
            "the artifact this case reads is the accepted revision the parent measured", True
        )
        channel.note(f"contract_sha256={contract_digest}")
        journey = Journey(config, channel, wire_oracle.WireContract(document))
        result = await journey.run()
    except Exception as error:  # noqa: BLE001 - the bounded failure is the only report
        channel.emit({"type": "failed", "reason": type(error).__name__})
        return 1
    channel.emit({"type": "done", "status": "ok", "conversationId": result["conversationId"]})
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
