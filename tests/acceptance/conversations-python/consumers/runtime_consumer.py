#!/usr/bin/env python3
"""Provisional phase 5 runtime consumer of the *installed* Conversations SDK.

This module is not part of the distribution and never imports the checkout's
``src`` tree: it runs from an external working directory inside a fresh offline
virtual environment that holds only the installed SDK and its hash-locked runtime
closure. It therefore proves what an ordinary runtime-only caller can observe:

* the installed distribution identity (name, version, Requires-Python, the single
  declared runtime requirement, console entry point) and that the import comes
  from that environment;
* that no development, build or test tool is importable here, so the lane really
  is runtime-only;
* the packaged resources (``py.typed`` marker, README, the runnable example and
  the authoritative OpenAPI artifact) and their digests;
* a representative journey through all eight published operations driven by an
  in-process ``httpx.MockTransport``: the prepared request bytes and contributed
  headers, the typed frozen records, tuple immutability and two typed refusals.

Every identifier, timestamp, cursor and answer below is written out literally. No
socket is opened, no fixture is contacted and no server answer is involved, so a
mocked observation can never be mistaken for a mounted one.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import importlib.metadata
import importlib.util
import json
import sys
import sysconfig
from dataclasses import FrozenInstanceError
from pathlib import Path
from typing import Any, Final

import httpx

#: Modules that must never be importable in a runtime-only lane.
DEV_MODULES: Final[tuple[str, ...]] = (
    "pytest",
    "mypy",
    "yaml",
    "build",
    "hatchling",
    "pluggy",
    "iniconfig",
    "pathspec",
    "trove_classifiers",
    "pyproject_hooks",
)

#: The frozen synthetic identifiers this consumer sends. They are fixed literals.
BASE_URL: Final = "https://partner.example"
TOKEN: Final = (
    "tkc_3f9c1b62-7d84-4e51-9a0c-2b6f8e4d7a15."
    "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
)
SUBJECT: Final = "partner-alias_9f3c2a"
CONVERSATION_ID: Final = "0b7f4a1e-9d65-4c1b-8f2a-3e4d5c6b7a89"
CLIENT_MESSAGE_ID: Final = "5c8e2d40-1a3b-4f6c-9d7e-8b0a1c2d3e4f"
MESSAGE_ID: Final = "9a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
CHALLENGE_ID: Final = "1f2e3d4c-5b6a-4978-8a6b-5c4d3e2f1a0b"
SUBMISSION_ID: Final = "2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d"
START_KEY: Final = "3c4d5e6f-7a8b-4c9d-9e0f-1a2b3c4d5e6f"
REQUEST_ID: Final = "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a"
CREATED_AT: Final = "2026-01-05T08:15:00.000Z"
ACCEPTED_AT: Final = "2026-01-05T08:15:30.250Z"
CURSOR: Final = "v1.k7Qm2c9Rw1sT4bY8nH0pLzXe5VgA3dF6jU"

CONTRIBUTED_HEADERS: Final[tuple[str, ...]] = (
    "accept",
    "authorization",
    "x-teekirol-subject",
    "content-type",
    "idempotency-key",
)
EMPTY_SHA256: Final = hashlib.sha256(b"").hexdigest()

#: ``(method, raw target, contributes JSON, contributes idempotency key)``.
EXPECTED_REQUESTS: Final[tuple[tuple[str, str, bool, bool], ...]] = (
    ("POST", "/v1/conversations", True, True),
    ("POST", f"/v1/conversations/{CONVERSATION_ID}/messages", True, False),
    ("GET", f"/v1/conversations/{CONVERSATION_ID}", False, False),
    (
        "POST",
        f"/v1/conversations/{CONVERSATION_ID}/messages/{CLIENT_MESSAGE_ID}/retry",
        False,
        False,
    ),
    ("GET", f"/v1/conversations/{CONVERSATION_ID}/messages?limit=2", False, False),
    ("POST", f"/v1/conversations/{CONVERSATION_ID}/verification", True, False),
    (
        "POST",
        f"/v1/conversations/{CONVERSATION_ID}/verification/{CHALLENGE_ID}"
        f"/submissions/{SUBMISSION_ID}/retry",
        False,
        False,
    ),
    ("POST", f"/v1/conversations/{CONVERSATION_ID}/handoff", True, False),
)


class ConsumerError(AssertionError):
    """One runtime observation contradicts the installed SDK's contract."""


def digests_of(package: str) -> dict[str, str]:
    """Digest every packaged resource of the installed distribution."""

    module = sys.modules[package]
    if module.__file__ is None:
        raise ConsumerError(f"{package} has no module file")
    directory = Path(module.__file__).parent
    return {
        path.relative_to(directory).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in sorted(directory.rglob("*"))
        if path.is_file() and "__pycache__" not in path.parts
    }


def json_response(
    status: int, body: object, headers: dict[str, str] | None = None
) -> httpx.Response:
    merged = {"content-type": "application/json", "x-request-id": REQUEST_ID}
    if headers is not None:
        merged.update(headers)
    return httpx.Response(status, content=json.dumps(body).encode("utf-8"), headers=merged)


class Recorder:
    """Answer one scripted request at a time and record what was prepared."""

    def __init__(self, answers: list[httpx.Response]) -> None:
        self._answers = list(answers)
        self.requests: list[dict[str, Any]] = []

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(
            {
                "method": request.method,
                "target": request.url.raw_path.decode("ascii"),
                "content": request.content,
                "headers": {
                    name: request.headers.get_list(name) for name in CONTRIBUTED_HEADERS
                },
                "cookies": request.headers.get_list("cookie"),
            }
        )
        if not self._answers:
            raise ConsumerError("the runtime consumer sent an unscripted request")
        return self._answers.pop(0)


def receipt_body() -> dict[str, Any]:
    return {
        "conversationId": CONVERSATION_ID,
        "clientMessageId": CLIENT_MESSAGE_ID,
        "messageId": MESSAGE_ID,
        "acceptedAt": ACCEPTED_AT,
        "status": "accepted",
    }


def state_body() -> dict[str, Any]:
    return {
        "conversationId": CONVERSATION_ID,
        "createdAt": CREATED_AT,
        "access": "verified",
        "verificationState": "verified",
        "challenge": None,
        "retrySubmissionId": None,
        "handoff": {"status": "requested"},
    }


def page_body() -> dict[str, Any]:
    return {
        "messages": [
            {
                "messageId": MESSAGE_ID,
                "role": "assistant",
                "createdAt": ACCEPTED_AT,
                "text": "A held reply.",
            }
        ],
        "nextCursor": CURSOR,
    }


def journey_answers() -> list[httpx.Response]:
    return [
        json_response(201, {"conversationId": CONVERSATION_ID, "createdAt": CREATED_AT}),
        json_response(202, receipt_body()),
        json_response(200, state_body()),
        json_response(202, receipt_body()),
        json_response(200, page_body()),
        json_response(200, {"outcome": "verified"}),
        json_response(200, {"outcome": "verified"}),
        json_response(200, {"status": "requested"}),
    ]


async def journey(recorder: Recorder) -> dict[str, Any]:
    """Await all eight published operations and describe what they produced."""

    from teekirol_conversations import (
        ConversationsClient,
        ConversationsError,
        VerificationResult,
    )

    observed: dict[str, Any] = {"records": [], "refusals": [], "frozen": False, "tuple": False}
    async with ConversationsClient(
        base_url=BASE_URL,
        token=TOKEN,
        subject=SUBJECT,
        _transport=httpx.MockTransport(recorder),
    ) as client:
        started = await client.start_conversation(idempotency_key=START_KEY)
        observed["records"].append(
            [type(started).__name__, started.conversation_id, started.created_at]
        )
        receipt = await client.send_message(
            conversation_id=started.conversation_id,
            client_message_id=CLIENT_MESSAGE_ID,
            text="I cannot sign in.",
        )
        observed["records"].append(
            [type(receipt).__name__, receipt.message_id, receipt.status, receipt.accepted_at]
        )
        state = await client.get_conversation(conversation_id=CONVERSATION_ID)
        handoff = state.handoff
        if handoff is None:
            raise ConsumerError("the projected handoff is missing")
        observed["records"].append(
            [type(state).__name__, state.access, state.verification_state, handoff.status]
        )
        replay = await client.retry_message(
            conversation_id=CONVERSATION_ID, client_message_id=CLIENT_MESSAGE_ID
        )
        observed["records"].append([type(replay).__name__, replay.message_id])
        page = await client.list_messages(conversation_id=CONVERSATION_ID, limit=2)
        observed["records"].append(
            [type(page).__name__, len(page.messages), page.messages[0].role, page.next_cursor]
        )
        verdict = await client.submit_verification(
            conversation_id=CONVERSATION_ID,
            challenge_id=CHALLENGE_ID,
            submission_id=SUBMISSION_ID,
            code="482913",
        )
        observed["records"].append([type(verdict).__name__, verdict.outcome])
        replayed = await client.retry_verification(
            conversation_id=CONVERSATION_ID,
            challenge_id=CHALLENGE_ID,
            submission_id=SUBMISSION_ID,
        )
        observed["records"].append([type(replayed).__name__, replayed.outcome])
        result = await client.request_handoff(conversation_id=CONVERSATION_ID)
        observed["records"].append([type(result).__name__, result.status])

        if not isinstance(verdict, VerificationResult):
            raise ConsumerError("submit_verification did not return a VerificationResult")
        try:
            verdict.outcome = "mismatched"  # type: ignore[misc]
        except FrozenInstanceError:
            observed["frozen"] = True
        else:
            raise ConsumerError("VerificationResult accepted an assignment")
        if not isinstance(page.messages, tuple):
            raise ConsumerError("the page messages are not an immutable tuple")
        observed["tuple"] = True

    # Two typed refusals through the same prepared code path.
    refused = Recorder(
        [json_response(409, {"error": {"code": "turn_pending", "requestId": REQUEST_ID}})]
    )
    async with ConversationsClient(
        base_url=BASE_URL,
        token=TOKEN,
        subject=SUBJECT,
        _transport=httpx.MockTransport(refused),
    ) as client:
        try:
            await client.send_message(
                conversation_id=CONVERSATION_ID,
                client_message_id=CLIENT_MESSAGE_ID,
                text="A second turn.",
            )
        except ConversationsError as error:
            observed["refusals"].append(
                [
                    type(error).__name__,
                    error.code,
                    error.status,
                    error.operation,
                    error.request_id,
                    error.retry_after_seconds,
                    error.commit_unknown,
                ]
            )
    unavailable = Recorder(
        [
            json_response(
                503,
                {"error": {"code": "temporarily_unavailable", "requestId": REQUEST_ID}},
                {"retry-after": "2"},
            )
        ]
    )
    async with ConversationsClient(
        base_url=BASE_URL,
        token=TOKEN,
        subject=SUBJECT,
        _transport=httpx.MockTransport(unavailable),
    ) as client:
        try:
            await client.start_conversation(idempotency_key=START_KEY)
        except ConversationsError as error:
            observed["refusals"].append(
                [
                    type(error).__name__,
                    error.code,
                    error.status,
                    error.operation,
                    error.request_id,
                    error.retry_after_seconds,
                    error.commit_unknown,
                ]
            )
    return observed


def check_requests(requests: list[dict[str, Any]]) -> list[str]:
    """Every prepared request matches the fixed expectation, header for header."""

    if len(requests) != len(EXPECTED_REQUESTS):
        raise ConsumerError(f"the journey prepared {len(requests)} requests")
    prepared: list[str] = []
    for request, (method, target, json_media, start_key) in zip(requests, EXPECTED_REQUESTS):
        if request["method"] != method or request["target"] != target:
            raise ConsumerError(f"prepared {request['method']} {request['target']}")
        headers = request["headers"]
        if headers["accept"] != ["application/json"]:
            raise ConsumerError(f"{target} did not send exactly one Accept")
        if headers["authorization"] != [f"Bearer {TOKEN}"]:
            raise ConsumerError(f"{target} did not send exactly one Authorization")
        if headers["x-teekirol-subject"] != [SUBJECT]:
            raise ConsumerError(f"{target} did not send exactly one subject header")
        expected_media = ["application/json"] if json_media else []
        if headers["content-type"] != expected_media:
            raise ConsumerError(f"{target} media type is {headers['content-type']}")
        expected_key = [START_KEY] if start_key else []
        if headers["idempotency-key"] != expected_key:
            raise ConsumerError(f"{target} start key is {headers['idempotency-key']}")
        if request["cookies"]:
            raise ConsumerError(f"{target} sent a cookie")
        content = request["content"]
        if json_media and not content.startswith(b"{"):
            raise ConsumerError(f"{target} body is not a JSON object")
        if not json_media and content:
            raise ConsumerError(f"{target} bodyless request carried bytes")
        prepared.append(f"{method} {target}")
    return prepared


def read_distribution(distribution: str) -> dict[str, Any]:
    metadata = importlib.metadata.metadata(distribution)
    installed = importlib.metadata.distribution(distribution)
    return {
        "version": importlib.metadata.version(distribution),
        "requiresPython": metadata["Requires-Python"],
        "requiresDist": sorted(metadata.get_all("Requires-Dist") or []),
        "license": metadata.get("License"),
        "classifiers": metadata.get_all("Classifier") or [],
        "entryPoints": sorted(
            f"{entry.name}={entry.value}"
            for entry in installed.entry_points
            if entry.group == "console_scripts"
        ),
        "directUrl": installed.read_text("direct_url.json"),
    }


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--distribution", required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--requires-python", required=True)
    parser.add_argument("--requires-dist", action="append", default=[])
    parser.add_argument("--contract-sha256", required=True)
    parser.add_argument("--entry-point", required=True)
    parser.add_argument(
        "--allow-dev-modules",
        action="store_true",
        help="an sdist lane installs its own builder, so relax only that check",
    )
    arguments = parser.parse_args(argv)

    import teekirol_conversations

    observations: dict[str, Any] = {"ok": False}
    checks: list[str] = []
    try:
        distribution = read_distribution(arguments.distribution)
        if distribution["version"] != arguments.version:
            raise ConsumerError(f"installed version is {distribution['version']}")
        if distribution["requiresPython"] != arguments.requires_python:
            raise ConsumerError(
                f"installed Requires-Python is {distribution['requiresPython']}"
            )
        if distribution["requiresDist"] != sorted(arguments.requires_dist):
            raise ConsumerError(f"installed Requires-Dist is {distribution['requiresDist']}")
        if distribution["license"]:
            raise ConsumerError("the internal preview must not declare a license")
        if any(item.startswith("License ::") for item in distribution["classifiers"]):
            raise ConsumerError("the internal preview must not declare a license classifier")
        if distribution["entryPoints"] != [arguments.entry_point]:
            raise ConsumerError(f"installed entry points are {distribution['entryPoints']}")
        checks.append("metadata")

        module = teekirol_conversations.__file__
        if module is None:
            raise ConsumerError("the SDK has no module file")
        purelib = sysconfig.get_paths()["purelib"]
        if not module.startswith(sys.prefix) or not module.startswith(purelib):
            raise ConsumerError(f"the SDK was imported from outside the environment: {module}")
        if str(importlib.util.find_spec("teekirol_conversations").origin) != module:
            raise ConsumerError("the SDK module path is ambiguous")
        checks.append("module-path")

        present = sorted(
            name for name in DEV_MODULES if importlib.util.find_spec(name) is not None
        )
        if present and not arguments.allow_dev_modules:
            raise ConsumerError(f"development modules are importable here: {present}")
        checks.append("runtime-only" if not present else "runtime-plus-builders")

        packaged = digests_of("teekirol_conversations")
        for required in (
            "py.typed",
            "README.md",
            "examples/support_conversation.py",
            "openapi/v1.yaml",
        ):
            if required not in packaged:
                raise ConsumerError(f"the installed package carries no {required}")
        if packaged["openapi/v1.yaml"] != arguments.contract_sha256:
            raise ConsumerError("the packaged contract digest is not the pinned digest")
        if packaged["py.typed"] != EMPTY_SHA256:
            raise ConsumerError("the typed marker is not empty")
        checks.append("resources")

        recorder = Recorder(journey_answers())
        observed = asyncio.run(journey(recorder))
        if observed["records"] != [
            ["ConversationStart", CONVERSATION_ID, CREATED_AT],
            ["MessageReceipt", MESSAGE_ID, "accepted", ACCEPTED_AT],
            ["ConversationState", "verified", "verified", "requested"],
            ["MessageReceipt", MESSAGE_ID],
            ["MessagePage", 1, "assistant", CURSOR],
            ["VerificationResult", "verified"],
            ["VerificationResult", "verified"],
            ["HandoffResult", "requested"],
        ]:
            raise ConsumerError(f"unexpected projected records: {observed['records']}")
        if observed["refusals"] != [
            ["ConversationsError", "turn_pending", 409, "sendMessage", REQUEST_ID, None, False],
            [
                "ConversationsError",
                "temporarily_unavailable",
                503,
                "startConversation",
                REQUEST_ID,
                2,
                True,
            ],
        ]:
            raise ConsumerError(f"unexpected refusals: {observed['refusals']}")
        if not observed["frozen"] or not observed["tuple"]:
            raise ConsumerError("the records are not frozen and immutable")
        prepared = check_requests(recorder.requests)
        checks.append("operations")

        observations.update(
            {
                "ok": True,
                "distribution": distribution,
                "modulePath": module,
                "python": sys.version.split()[0],
                "resources": packaged,
                "prepared": prepared,
                "checks": checks,
            }
        )
    except ConsumerError as error:
        observations["error"] = str(error)
        print(str(error), file=sys.stderr)
    print(json.dumps(observations, sort_keys=True))
    return 0 if observations["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
