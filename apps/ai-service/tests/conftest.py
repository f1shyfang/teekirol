"""Shared fixtures for the AI-service tests.

Every contract document the tests send is either a shared fixture from
`packages/shared-types/fixtures/v1` or that fixture with a documented patch, so a test
failure points at behaviour rather than at a hand-rolled schema copy.
"""

from __future__ import annotations

import copy
import uuid
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.contracts import ContractRuntime, load_runtime
from app.fakes.booking import FakeBookingConnector
from app.main import create_app
from app.service import ConversationService

COMPANY = "4f3d2c1b-0a99-4b88-8776-655443322110"
CASE = "6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928"
BOOKING = "1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4051"
SERVICE = "2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d"
CUSTOMER = "aaaaaaaa-0000-4000-8000-000000000001"
VERIFICATION = "bbbbbbbb-0000-4000-8000-000000000001"
OTHER_BOOKING = "9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a"

CHAT_ADDRESS = "chat-session-8f21a0"
CURRENT_SLOT = {"date": "2026-03-05", "startTime": "09:00"}
FRIDAY_10 = {"date": "2026-03-06", "startTime": "10:00"}
FRIDAY_1430 = {"date": "2026-03-06", "startTime": "14:30"}
SATURDAY_11 = {"date": "2026-03-07", "startTime": "11:00"}


@pytest.fixture(scope="session")
def runtime() -> ContractRuntime:
    return load_runtime()


@pytest.fixture()
def service(runtime: ContractRuntime) -> ConversationService:
    return ConversationService(runtime, max_read_age_seconds=600)


@pytest.fixture()
def client(service: ConversationService) -> TestClient:
    """A client for the explicitly injected local mode.

    A normal start of the service has no request-binding credential and refuses every `/v1/*`
    call, so the many message-shape tests below inject the local mode deliberately. The signed
    boundary itself is exercised in `test_boundary.py` with real fixtures.
    """
    settings = Settings(allow_unauthenticated_local=True)
    with TestClient(create_app(service=service, settings=settings)) as test_client:
        yield test_client


def booking_facts(**overrides: Any) -> dict[str, Any]:
    facts: dict[str, Any] = {
        "readAt": "2026-03-04T02:16:00.000Z",
        "sourceRecord": "booking-sandbox.bookings",
        "booking": {
            "bookingId": BOOKING,
            "serviceId": SERVICE,
            "serviceName": "Initial consultation",
            "currentSlot": dict(CURRENT_SLOT),
            "reference": "BK-88213",
        },
        "availability": [
            {
                "slot": dict(FRIDAY_10),
                "feeMinor": 1500,
                "priceDifferenceMinor": 0,
                "currency": "AUD",
                "available": True,
                "availabilityId": "avail-20260306-1000",
            },
            {
                "slot": dict(FRIDAY_1430),
                "feeMinor": 1500,
                "priceDifferenceMinor": 500,
                "currency": "AUD",
                "available": True,
                "availabilityId": "avail-20260306-1430",
            },
        ],
        "policyVersion": "3.2.0",
    }
    facts.update(overrides)
    return facts


@pytest.fixture()
def connector(runtime: ContractRuntime) -> FakeBookingConnector:
    return FakeBookingConnector(runtime, facts=booking_facts())


@pytest.fixture()
def actor(runtime: ContractRuntime) -> dict[str, Any]:
    return copy.deepcopy(runtime.fixture("valid/actor.customer-booking.json"))


@pytest.fixture()
def verification(runtime: ContractRuntime) -> dict[str, Any]:
    return copy.deepcopy(runtime.fixture("valid/verification.succeeded-booking.json"))


@pytest.fixture()
def case_document(runtime: ContractRuntime) -> dict[str, Any]:
    document = copy.deepcopy(runtime.fixture("valid/case.booking-change-open.json"))
    document["status"] = "open"
    document["pendingActions"] = []
    document["lastConfirmedStep"] = {
        "stepId": "identity-1",
        "step": "identity_verified",
        "recordedAt": "2026-03-04T02:15:00.000Z",
    }
    return document


def make_request(
    *,
    text: str,
    requested_at: str,
    live: dict[str, Any] | None,
    actor: dict[str, Any],
    case: dict[str, Any],
    verification: dict[str, Any] | None = None,
    proposal: dict[str, Any] | None = None,
    operations: list[dict[str, Any]] | None = None,
    handoff: dict[str, Any] | None = None,
    channel: str = "web_chat",
    address: str = CHAT_ADDRESS,
    provider: dict[str, Any] | None = None,
) -> dict[str, Any]:
    body: dict[str, Any] = {
        "contractVersion": "1.0",
        "companyId": COMPANY,
        "caseId": CASE,
        "messageId": str(uuid.uuid4()),
        "channel": channel,
        "sender": {"channel": channel, "address": address},
        "text": text,
        "requestedAt": requested_at,
        "actor": actor,
        "case": case,
    }
    if verification is not None:
        body["verification"] = verification
    if proposal is not None:
        body["proposal"] = proposal
    if operations:
        body["operations"] = operations
    if handoff is not None:
        body["handoff"] = handoff
    if live is not None:
        body["live"] = live.model_dump() if hasattr(live, "model_dump") else live
    if provider is not None:
        body["provider"] = provider
    return body


def turn(
    client: TestClient,
    *,
    text: str,
    requested_at: str,
    live: dict[str, Any] | None = None,
    actor: dict[str, Any],
    case: dict[str, Any],
    verification: dict[str, Any] | None = None,
    proposal: dict[str, Any] | None = None,
    operations: list[dict[str, Any]] | None = None,
    handoff: dict[str, Any] | None = None,
    channel: str = "web_chat",
    provider: dict[str, Any] | None = None,
) -> dict[str, Any]:
    body = make_request(
        text=text,
        requested_at=requested_at,
        live=live,
        actor=actor,
        case=case,
        verification=verification if verification is not None else None,
        proposal=proposal,
        operations=operations,
        handoff=handoff,
        channel=channel,
        provider=provider,
    )
    response = client.post("/v1/turns", json=body)
    assert response.status_code == 201, response.text
    return response.json()


def operation_document(
    runtime: ContractRuntime,
    *,
    proposal: dict[str, Any],
    status: str,
    status_detail: str,
    reference: str | None = None,
    attempt_outcome: str | None = None,
    requested_at: str = "2026-03-04T02:18:00.000Z",
) -> dict[str, Any]:
    operation_key = f"booking.change-{CASE[:8]}-{proposal['parameters']['toSlot']['date'].replace('-', '')}"
    outcome = attempt_outcome or {
        "confirmed": "succeeded",
        "rejected": "rejected",
        "failed": "failed",
        "unknown": "unknown",
        "pending": "unknown",
        "in_flight": "unknown",
    }.get(status, "unknown")
    document: dict[str, Any] = {
        "contractVersion": "1.0",
        "operationId": "ffffffff-0000-4000-8000-000000000001",
        "operationKey": operation_key,
        "companyId": COMPANY,
        "caseId": CASE,
        "proposalId": proposal["proposalId"],
        "action": "booking.update",
        "parametersDigest": proposal["parametersDigest"],
        "requestedAt": requested_at,
        "status": status,
        "statusDetail": status_detail,
        "attempts": [
            {
                "attemptNumber": 1,
                "operationKey": operation_key,
                "startedAt": requested_at,
                "finishedAt": requested_at,
                "outcome": outcome,
            }
        ],
        "requiresReconciliation": status == "unknown" or status_detail == "timeout_after_write",
        "connector": {"connectorId": "booking-sandbox", "idempotentWrite": True, "lookupSupported": True},
    }
    if reference:
        document["externalReference"] = reference
    return runtime.require("operation", document)


def results_submission(
    observed_at: str,
    results: list[dict[str, Any]],
    *,
    channel: str = "web_chat",
    address: str = CHAT_ADDRESS,
) -> dict[str, Any]:
    return {
        "observedAt": observed_at,
        "results": results,
        "channel": channel,
        "sender": {"channel": channel, "address": address},
    }
