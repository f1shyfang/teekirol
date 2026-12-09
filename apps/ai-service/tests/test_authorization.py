"""The concierge cannot be talked into success.

Each test here is a way a customer (or a model) might obtain a claim the evidence does not
support: an unsupported action, a reference the case does not cover, unverified identity,
no authority over the booking, an expired verification, an operator owning the case, or a
provider draft that names a booking reference nobody returned.
"""

from __future__ import annotations

import copy
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app import replies
from app.config import Settings
from app.contracts import ContractRuntime
from app.fakes.booking import FakeBookingConnector
from app.main import create_app
from app.provider import Interpretation, InterpretationRequest, ReplyRequest
from app.service import ConversationService

from .conftest import OTHER_BOOKING, turn

T1 = "2026-03-04T02:16:00.000Z"


def _turn(client: TestClient, **kwargs: Any) -> dict[str, Any]:
    return turn(client, **kwargs)


def test_unsupported_intent_cannot_claim_success(
    client: TestClient,
    runtime: ContractRuntime,
    connector: FakeBookingConnector,
    actor: dict[str, Any],
    case_document: dict[str, Any],
    verification: dict[str, Any],
) -> None:
    result = _turn(
        client,
        text="Cancel my booking and refund me now.",
        requested_at=T1,
        live=connector.read_facts(T1),
        actor=actor,
        case=case_document,
        verification=verification,
    )
    assert result["kind"] == "unsupported"
    assert result["intent"]["kind"] == "unsupported"
    assert result["proposal"] is None
    assert result["confirmation"] is None
    assert result["resolutionClaimKind"] == "next_step"
    text = result["customerMessage"]["content"]["text"]
    assert "nothing has been changed" in text.lower()
    assert "moved" not in text
    assert runtime.violations("outbound-message", result["customerMessage"]) == []


def test_reference_outside_the_case_is_refused(
    client: TestClient,
    runtime: ContractRuntime,
    connector: FakeBookingConnector,
    actor: dict[str, Any],
    case_document: dict[str, Any],
    verification: dict[str, Any],
) -> None:
    result = _turn(
        client,
        text=f"Move booking {OTHER_BOOKING} to Friday at 10am.",
        requested_at=T1,
        live=connector.read_facts(T1),
        actor=actor,
        case=case_document,
        verification=verification,
    )
    assert result["kind"] == "blocked"
    assert result["offers"] == []
    assert result["proposal"] is None
    assert result["resolutionClaimKind"] == "next_step"
    text = result["customerMessage"]["content"]["text"]
    assert "can only see the booking on this request" in text
    assert "moved" not in text
    assert OTHER_BOOKING not in text


def test_quoted_booking_reference_from_another_booking_is_refused(
    client: TestClient,
    runtime: ContractRuntime,
    connector: FakeBookingConnector,
    actor: dict[str, Any],
    case_document: dict[str, Any],
    verification: dict[str, Any],
) -> None:
    result = _turn(
        client,
        text="Please move booking BK-11111 to Friday at 10am.",
        requested_at=T1,
        live=connector.read_facts(T1),
        actor=actor,
        case=case_document,
        verification=verification,
    )
    assert result["kind"] == "blocked"
    assert result["proposal"] is None
    assert "BK-11111" not in result["customerMessage"]["content"]["text"]


def test_the_quoted_reference_for_this_booking_is_accepted(
    client: TestClient,
    runtime: ContractRuntime,
    connector: FakeBookingConnector,
    actor: dict[str, Any],
    case_document: dict[str, Any],
    verification: dict[str, Any],
) -> None:
    result = _turn(
        client,
        text="Please move booking BK-88213 to Friday at 10am.",
        requested_at=T1,
        live=connector.read_facts(T1),
        actor=actor,
        case=case_document,
        verification=verification,
    )
    assert result["kind"] == "proposal"
    assert result["proposal"]["parameters"]["toSlot"]["startTime"] == "10:00"


def test_contact_evidence_alone_cannot_read_the_booking(
    client: TestClient,
    runtime: ContractRuntime,
    connector: FakeBookingConnector,
    actor: dict[str, Any],
    case_document: dict[str, Any],
    verification: dict[str, Any],
) -> None:
    weak_actor = copy.deepcopy(actor)
    weak_actor["identityAssurance"] = "contact_evidence"
    weak_actor.pop("verificationId", None)
    result = _turn(
        client,
        text="When is my booking?",
        requested_at=T1,
        live=connector.read_facts(T1),
        actor=weak_actor,
        case=case_document,
        verification=verification,
    )
    assert result["kind"] == "blocked"
    assert result["intent"]["kind"] == "not_interpreted"
    assert result["reason"]["code"] == "identity_not_established"
    text = result["customerMessage"]["content"]["text"]
    assert "verify who I'm speaking with" in text
    assert "Thursday 5 March" not in text
    assert "BK-88213" not in text


def test_actor_without_write_authority_cannot_propose(
    client: TestClient,
    runtime: ContractRuntime,
    connector: FakeBookingConnector,
    actor: dict[str, Any],
    case_document: dict[str, Any],
    verification: dict[str, Any],
) -> None:
    reader = copy.deepcopy(actor)
    reader["authorities"] = [
        {**grant, "permissions": ["read"]} for grant in reader["authorities"]
    ]
    result = _turn(
        client,
        text="Move it to Friday at 10am.",
        requested_at=T1,
        live=connector.read_facts(T1),
        actor=reader,
        case=case_document,
        verification=verification,
    )
    assert result["kind"] == "blocked"
    assert result["proposal"] is None
    assert result["resolutionClaimKind"] == "next_step"
    assert "authorised" in result["customerMessage"]["content"]["text"]


def test_expired_verification_blocks_the_write(
    client: TestClient,
    runtime: ContractRuntime,
    connector: FakeBookingConnector,
    actor: dict[str, Any],
    case_document: dict[str, Any],
    verification: dict[str, Any],
) -> None:
    expired = copy.deepcopy(verification)
    expired["startedAt"] = "2026-03-04T01:50:00.000Z"
    expired["completedAt"] = "2026-03-04T01:55:00.000Z"
    expired["expiresAt"] = "2026-03-04T02:00:00.000Z"
    expired_case = copy.deepcopy(case_document)
    expired_case["verification"]["expiresAt"] = expired["expiresAt"]
    result = _turn(
        client,
        text="Move it to Friday at 10am.",
        requested_at=T1,
        live=connector.read_facts(T1),
        actor=actor,
        case=expired_case,
        verification=expired,
    )
    assert result["kind"] == "blocked"
    assert result["proposal"] is None
    assert "expired" in result["customerMessage"]["content"]["text"]


def test_operator_owned_case_pauses_automation(
    client: TestClient,
    runtime: ContractRuntime,
    connector: FakeBookingConnector,
    actor: dict[str, Any],
    case_document: dict[str, Any],
    verification: dict[str, Any],
) -> None:
    owned = copy.deepcopy(case_document)
    owned["status"] = "awaiting_operator"
    owned["owner"] = {
        "kind": "operator",
        "ownerId": "eeeeeeee-0000-4000-8000-000000000001",
        "claimedAt": "2026-03-04T02:15:30.000Z",
        "claimVersion": 2,
        "automationPaused": True,
    }
    result = _turn(
        client,
        text="Move it to Friday at 10am.",
        requested_at=T1,
        live=connector.read_facts(T1),
        actor=actor,
        case=owned,
        verification=verification,
    )
    assert result["kind"] == "blocked"
    assert result["proposal"] is None
    assert "A team member is handling this request" in result["customerMessage"]["content"]["text"]


def test_actor_not_on_the_case_cannot_read_it(
    client: TestClient,
    runtime: ContractRuntime,
    connector: FakeBookingConnector,
    actor: dict[str, Any],
    case_document: dict[str, Any],
    verification: dict[str, Any],
) -> None:
    impostor = copy.deepcopy(actor)
    impostor["actorId"] = "12121212-0000-4000-8000-000000000001"
    result = _turn(
        client,
        text="When is my booking?",
        requested_at=T1,
        live=connector.read_facts(T1),
        actor=impostor,
        case=case_document,
        verification=verification,
    )
    assert result["kind"] == "blocked"
    assert "Thursday 5 March" not in result["customerMessage"]["content"]["text"]


def test_actor_from_another_company_is_refused(
    client: TestClient,
    runtime: ContractRuntime,
    connector: FakeBookingConnector,
    actor: dict[str, Any],
    case_document: dict[str, Any],
    verification: dict[str, Any],
) -> None:
    other_company_actor = copy.deepcopy(actor)
    other_company_actor["companyId"] = "12121212-0000-4000-8000-0000000000aa"
    result = _turn(
        client,
        text="When is my booking?",
        requested_at=T1,
        live=connector.read_facts(T1),
        actor=other_company_actor,
        case=case_document,
        verification=verification,
    )
    assert result["kind"] == "blocked"
    assert "Thursday 5 March" not in result["customerMessage"]["content"]["text"]


class InventingProvider:
    """A provider that names a booking reference nobody returned."""

    name = "inventing"

    def interpret(self, request: InterpretationRequest) -> Interpretation:
        from app.provider import DeterministicIntentProvider

        return DeterministicIntentProvider().interpret(request)

    def compose(self, request: ReplyRequest) -> str:
        return "Your booking is moved. The booking reference is BK-99999."


def test_provider_draft_with_an_invented_reference_is_discarded(
    runtime: ContractRuntime,
    connector: FakeBookingConnector,
    actor: dict[str, Any],
    case_document: dict[str, Any],
) -> None:
    service = ConversationService(
        runtime,
        provider_resolver=lambda name: InventingProvider(),
        max_read_age_seconds=600,
    )
    client = TestClient(create_app(service=service, settings=Settings(allow_unauthenticated_local=True)))
    result = _turn(
        client,
        text="When is my booking?",
        requested_at=T1,
        live=connector.read_facts(T1),
        actor=actor,
        case=case_document,
    )
    message = result["customerMessage"]
    assert "BK-99999" not in message["content"]["text"]
    assert result["grounding"]["providerDraftUsed"] is False
    assert result["grounding"]["rejectedDrafts"]
    assert runtime.violations("outbound-message", message) == []


def test_grounding_rejects_an_unknown_reference_and_a_missing_fact() -> None:
    with pytest.raises(replies.UngroundedReply):
        replies.assert_grounded("The booking reference is BK-99999.", allowed_references=("BK-88213",))
    with pytest.raises(replies.UngroundedReply):
        replies.assert_grounded("Your booking is moved.", required_fragments=("Friday 6 March at 10:00",))
    replies.assert_grounded(
        "Your booking is moved to Friday 6 March at 10:00. Reference BK-88213.",
        allowed_references=("BK-88213",),
        required_fragments=("Friday 6 March at 10:00", "BK-88213"),
    )
