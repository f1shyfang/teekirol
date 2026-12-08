"""A full booking replay: ambiguity, changed price, confirmation, pending, completed.

One conversation, driven through the HTTP surface, with the deterministic fake as the
booking backend. The test asserts what the customer is told at each step and that the
claim in every reply matches the evidence behind it.
"""

from __future__ import annotations

from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.contracts import ContractRuntime
from app.fakes.booking import FakeBookingConnector
from app.models import Slot

from .conftest import (
    CASE,
    COMPANY,
    FRIDAY_10,
    FRIDAY_1430,
    make_request,
    operation_document,
    results_submission,
    turn,
)

T1 = "2026-03-04T02:16:00.000Z"
T2 = "2026-03-04T02:16:30.000Z"
T3 = "2026-03-04T02:17:00.000Z"
T4 = "2026-03-04T02:17:30.000Z"
T5 = "2026-03-04T02:18:00.000Z"
T6 = "2026-03-04T02:19:00.000Z"
T7 = "2026-03-04T02:20:00.000Z"


def assert_valid_message(runtime: ContractRuntime, result: dict[str, Any]) -> dict[str, Any]:
    message = result["customerMessage"]
    assert runtime.violations("outbound-message", message) == []
    return message


def test_booking_replay_from_ambiguity_to_confirmed_change(
    client: TestClient,
    runtime: ContractRuntime,
    connector: FakeBookingConnector,
    actor: dict[str, Any],
    case_document: dict[str, Any],
    verification: dict[str, Any],
) -> None:
    # 1. "I need to move my booking to Friday" — two Friday times are free, so the
    #    concierge offers both with the fee and claims nothing yet.
    first = turn(
        client,
        text="I need to move my booking to Friday.",
        requested_at=T1,
        live=connector.read_facts(T1),
        actor=actor,
        case=case_document,
        verification=verification,
    )
    assert first["kind"] == "options"
    assert [offer["slot"] for offer in first["offers"]] == [FRIDAY_10, FRIDAY_1430]
    assert first["proposal"] is None
    assert first["resolutionClaimKind"] == "next_step"
    message = assert_valid_message(runtime, first)
    offer_text = message["content"]["text"]
    # Each option carries its own price, so the AUD 5.00 difference on the later time
    # is visible rather than averaged into one "from" figure.
    assert "Friday 6 March at 10:00 for AUD 15.00" in offer_text
    assert "Friday 6 March at 14:30 for AUD 20.00" in offer_text
    first_turn_id = first["turnId"]

    # 2. "the 10 o'clock one" resolves to exactly one slot, so the concierge proposes the
    #    typed change and waits for an explicit confirmation.
    second = turn(
        client,
        text="The 10 o'clock one.",
        requested_at=T2,
        live=connector.read_facts(T2),
        actor=actor,
        case=case_document,
        verification=verification,
    )
    assert second["kind"] == "proposal"
    proposal = second["proposal"]
    assert runtime.violations("action-proposal", proposal) == []
    assert proposal["parameters"]["toSlot"] == FRIDAY_10
    assert proposal["parameters"]["feeMinor"] == 1500
    assert proposal["status"] == "awaiting_confirmation"
    assert "confirmation" not in proposal
    assert second["confirmation"] is None
    assert second["resolutionClaimKind"] == "next_step"
    assert "AUD 15.00" in assert_valid_message(runtime, second)["content"]["text"]
    first_digest = proposal["parametersDigest"]

    # 3. The price changes before the customer confirms. "yes" cannot confirm the old
    #    price: a new proposal is required and the earlier confirmation is void.
    connector.set_fee(Slot(**FRIDAY_10), 2500)
    third = turn(
        client,
        text="Yes please.",
        requested_at=T3,
        live=connector.read_facts(T3),
        actor=actor,
        case=case_document,
        verification=verification,
    )
    assert third["kind"] == "proposal"
    changed = third["proposal"]
    assert runtime.violations("action-proposal", changed) == []
    assert changed["parametersDigest"] != first_digest
    assert changed["parameters"]["feeMinor"] == 2500
    assert third["confirmation"] is None
    assert third["resolutionClaimKind"] != "action_confirmed"
    text = assert_valid_message(runtime, third)["content"]["text"]
    assert "AUD 25.00" in text
    assert "AUD 15.00" in text
    assert "changed" in text

    # 4. Confirming the new price records exactly one confirmation, bound by digest.
    fourth = turn(
        client,
        text="Yes, go ahead.",
        requested_at=T4,
        live=connector.read_facts(T4),
        actor=actor,
        case=case_document,
        verification=verification,
    )
    assert fourth["kind"] == "confirmation_ready"
    confirmation = fourth["confirmation"]
    assert runtime.violations("confirmation", confirmation) == []
    assert confirmation["parametersDigest"] == changed["parametersDigest"]
    assert confirmation["confirmedBy"] == {"actorId": actor["actorId"], "kind": "customer"}
    assert any("AUD 25.00" in effect for effect in confirmation["materialEffects"])
    assert fourth["resolutionClaimKind"] == "none"
    assert_valid_message(runtime, fourth)
    confirmed_turn_id = fourth["turnId"]

    # 5. The write is submitted but the backend has not settled it: the customer is told
    #    it is not done yet, and no success is claimed.
    pending_operation = operation_document(
        runtime,
        proposal=changed,
        status="pending",
        status_detail="dispatched",
        requested_at="2026-03-04T02:18:00.000Z",
    )
    pending = client.post(
        f"/v1/turns/{confirmed_turn_id}/results",
        json=results_submission(T5, [{"kind": "operation", "operation": pending_operation}]),
    )
    assert pending.status_code == 200, pending.text
    pending_result = pending.json()
    assert pending_result["resolutionClaimKind"] == "pending_update"
    pending_message = assert_valid_message(runtime, pending_result)
    assert pending_message["resolutionClaim"] == {
        "kind": "pending_update",
        "operationId": pending_operation["operationId"],
        "reason": "backend_pending",
    }
    pending_text = pending_message["content"]["text"]
    assert "not done yet" in pending_text
    assert "BK-" not in pending_text

    # 6. A timeout after the write may have applied: the concierge says it is checking and
    #    never retries, so the reply is an unknown outcome rather than a rejection.
    operation_key = pending_operation["operationKey"]
    connector.timeout_next_write(operation_key)
    timeout_response = connector.execute(
        invocation_id="55555555-0000-4000-8000-000000000010",
        case_id=CASE,
        company_id=COMPANY,
        operation_id=pending_operation["operationId"],
        operation_key=operation_key,
        parameters=changed["parameters"],
        observed_at=T6,
    )
    assert timeout_response["status"] == "unknown"
    unknown = client.post(
        f"/v1/turns/{confirmed_turn_id}/results",
        json=results_submission(
            T6,
            [
                {
                    "kind": "connector_response",
                    "response": timeout_response,
                    "operationId": pending_operation["operationId"],
                    "caseId": CASE,
                }
            ],
        ),
    )
    assert unknown.status_code == 200, unknown.text
    unknown_result = unknown.json()
    assert unknown_result["resolutionClaimKind"] == "pending_update"
    unknown_message = assert_valid_message(runtime, unknown_result)
    assert unknown_message["resolutionClaim"]["reason"] == "outcome_unknown"
    unknown_text = unknown_message["content"]["text"]
    assert "checking" in unknown_text
    assert "BK-" not in unknown_text

    # 7. The lookup settles the same operation key: now, and only now, the change is
    #    reported as confirmed, with the backend reference read back.
    lookup_response = connector.lookup(
        invocation_id="55555555-0000-4000-8000-000000000011",
        operation_key=operation_key,
        observed_at=T7,
    )
    assert lookup_response["status"] == "ok"
    reference = lookup_response["lookup"]["externalReference"]
    confirmed = client.post(
        f"/v1/turns/{confirmed_turn_id}/results",
        json=results_submission(
            T7,
            [
                {
                    "kind": "connector_response",
                    "response": lookup_response,
                    "operationId": pending_operation["operationId"],
                    "caseId": CASE,
                }
            ],
        ),
    )
    assert confirmed.status_code == 200, confirmed.text
    confirmed_result = confirmed.json()
    assert confirmed_result["resolutionClaimKind"] == "action_confirmed"
    confirmed_message = assert_valid_message(runtime, confirmed_result)
    assert confirmed_message["resolutionClaim"] == {
        "kind": "action_confirmed",
        "operationId": pending_operation["operationId"],
        "externalReference": reference,
    }
    confirmed_text = confirmed_message["content"]["text"]
    assert "Friday 6 March at 10:00" in confirmed_text
    assert reference in confirmed_text
    assert confirmed_message["content"]["kind"] == "readback"

    # 8. A repeat "yes" after confirmation cannot record a second confirmation.
    repeat = turn(
        client,
        text="Yes, confirm it again.",
        requested_at=T4,
        live=connector.read_facts(T4),
        actor=actor,
        case=case_document,
        verification=verification,
        proposal=confirmed_result["proposal"],
    )
    assert repeat["kind"] == "reply"
    assert repeat["confirmation"] is None
    assert repeat["resolutionClaimKind"] == "next_step"
    repeat_text = assert_valid_message(runtime, repeat)["content"]["text"]
    assert "already confirmed" in repeat_text

    # The turn store keeps the evidence the operator view needs.
    stored = client.get(f"/v1/turns/{first_turn_id}/results")
    assert stored.status_code == 200
    assert stored.json()["outcomes"] == []
    recorded = client.get(f"/v1/turns/{confirmed_turn_id}/results").json()
    assert [outcome["status"] for outcome in recorded["outcomes"]] == ["pending", "unknown", "confirmed"]
    assert len(recorded["replies"]) == 3


def test_changed_fee_wording_and_digest_are_the_only_difference(
    client: TestClient,
    runtime: ContractRuntime,
    connector: FakeBookingConnector,
    actor: dict[str, Any],
    case_document: dict[str, Any],
    verification: dict[str, Any],
) -> None:
    """A fee change invalidates authorisation without changing anything else."""
    proposal_turn = turn(
        client,
        text="Move it to Friday at 10am.",
        requested_at=T1,
        live=connector.read_facts(T1),
        actor=actor,
        case=case_document,
        verification=verification,
    )
    assert proposal_turn["kind"] == "proposal"
    original = proposal_turn["proposal"]

    connector.set_fee(Slot(**FRIDAY_10), 1500, price_difference_minor=700)
    reprice = turn(
        client,
        text="Yes.",
        requested_at=T2,
        live=connector.read_facts(T2),
        actor=actor,
        case=case_document,
        verification=verification,
    )
    assert reprice["kind"] == "proposal"
    assert reprice["proposal"]["parametersDigest"] != original["parametersDigest"]
    assert reprice["proposal"]["parameters"]["priceDifferenceMinor"] == 700
    assert reprice["confirmation"] is None
    assert runtime.violations("action-proposal", reprice["proposal"]) == []


@pytest.mark.parametrize(
    ("ambiguous_reply", "affirmative_reply"),
    [
        ("Is it okay to decide later?", "Yes, go ahead."),
        ("Can I confirm later?", "Yes please."),
        ("How do I confirm", "I confirm the change."),
        ("Okay, I need to check first.", "Okay."),
        ("Yes, but only if the fee changes.", "Please confirm it."),
        ("Confirm the change?", "Confirm the change."),
        ("Is it not okay to decide later?", "Yes, Friday at 10am."),
        ("Is Friday at 10am okay?", "Yes, go ahead with the change."),
        ("Yes, Friday at 99am.", "Yes, Friday at 10am."),
        ("Can I cancel the booking change later?", "Yes, go ahead."),
    ],
)
def test_paid_booking_change_requires_explicit_assent(
    client: TestClient,
    connector: FakeBookingConnector,
    actor: dict[str, Any],
    case_document: dict[str, Any],
    verification: dict[str, Any],
    ambiguous_reply: str,
    affirmative_reply: str,
) -> None:
    connector.lose_slot(Slot(**FRIDAY_1430))
    proposal_turn = turn(
        client,
        text="Move it to Friday at 10am.",
        requested_at=T1,
        live=connector.read_facts(T1),
        actor=actor,
        case=case_document,
        verification=verification,
    )
    proposal = proposal_turn["proposal"]
    assert proposal["status"] == "awaiting_confirmation"
    assert proposal["parameters"]["feeMinor"] > 0

    ambiguous = turn(
        client,
        text=ambiguous_reply,
        requested_at=T2,
        live=connector.read_facts(T2),
        actor=actor,
        case=case_document,
        verification=verification,
    )
    assert ambiguous["kind"] != "confirmation_ready"
    assert ambiguous["confirmation"] is None

    assent = turn(
        client,
        text=affirmative_reply,
        requested_at=T3,
        live=connector.read_facts(T3),
        actor=actor,
        case=case_document,
        verification=verification,
    )
    assert assent["kind"] == "confirmation_ready"
    assert assent["confirmation"]["proposalId"] == proposal["proposalId"]
    assert assent["confirmation"]["parametersDigest"] == proposal["parametersDigest"]


@pytest.mark.parametrize("decline", [
    "No, I do not want this change.",
    "no I do not want this change",
    "no please do not change it",
    "never mind",
    "cancel the booking change",
])
def test_declined_proposal_is_returned_and_the_same_slot_can_be_quoted_again(
    client: TestClient,
    connector: FakeBookingConnector,
    actor: dict[str, Any],
    case_document: dict[str, Any],
    verification: dict[str, Any],
    decline: str,
) -> None:
    context = {"actor": actor, "case": case_document, "verification": verification}
    selected = "Move it to Friday at 10am."
    original = turn(client, text=selected, requested_at=T1, live=connector.read_facts(T1), **context)["proposal"]
    refusal = turn(
        client, text=decline, requested_at=T2, live=connector.read_facts(T2),
        proposal=original, **context,
    )
    rejected = refusal["proposal"]
    assert rejected == {**original, "status": "rejected"}
    assert refusal["confirmation"] is None

    later_assent = turn(
        client, text="Yes, go ahead.", requested_at=T3, live=connector.read_facts(T3), proposal=rejected, **context,
    )
    assert later_assent["confirmation"] is None

    fresh = turn(
        client, text=selected, requested_at=T4, live=connector.read_facts(T4), proposal=rejected, **context,
    )["proposal"]
    assert fresh["status"] == "awaiting_confirmation"
    assert fresh["proposalId"] != original["proposalId"]
    assert fresh["parametersDigest"] == original["parametersDigest"]


def test_slot_lost_after_quote_offers_current_alternatives(
    client: TestClient,
    runtime: ContractRuntime,
    connector: FakeBookingConnector,
    actor: dict[str, Any],
    case_document: dict[str, Any],
    verification: dict[str, Any],
) -> None:
    proposal_turn = turn(
        client,
        text="The 10 o'clock one please.",
        requested_at=T1,
        live=connector.read_facts(T1),
        actor=actor,
        case=case_document,
        verification=verification,
    )
    assert proposal_turn["kind"] == "proposal"
    assert proposal_turn["proposal"]["parameters"]["toSlot"] == FRIDAY_10

    connector.lose_slot(Slot(**FRIDAY_10))
    after_loss = turn(
        client,
        text="Yes please.",
        requested_at=T2,
        live=connector.read_facts(T2),
        actor=actor,
        case=case_document,
        verification=verification,
    )
    assert after_loss["confirmation"] is None
    assert after_loss["kind"] == "options"
    assert after_loss["proposal"]["status"] == "expired"
    assert [offer["slot"] for offer in after_loss["offers"]] == [FRIDAY_1430]
    assert after_loss["resolutionClaimKind"] == "next_step"
    text = assert_valid_message(runtime, after_loss)["content"]["text"]
    assert "no longer available" in text
    assert "Friday 6 March at 14:30 for AUD 20.00" in text


def test_question_about_the_booking_is_answered_from_the_record(
    client: TestClient,
    runtime: ContractRuntime,
    connector: FakeBookingConnector,
    actor: dict[str, Any],
    case_document: dict[str, Any],
    verification: dict[str, Any],
) -> None:
    answer = turn(
        client,
        text="When is my booking?",
        requested_at=T1,
        live=connector.read_facts(T1),
        actor=actor,
        case=case_document,
        verification=verification,
    )
    assert answer["kind"] == "reply"
    assert answer["resolutionClaimKind"] == "answer_from_record"
    message = assert_valid_message(runtime, answer)
    assert message["resolutionClaim"] == {
        "kind": "answer_from_record",
        "sourceRecord": "booking-sandbox.bookings",
        "readAt": T1,
    }
    assert "Thursday 5 March at 09:00" in message["content"]["text"]


def test_rejected_write_reports_no_change_and_no_reference(
    client: TestClient,
    runtime: ContractRuntime,
    connector: FakeBookingConnector,
    actor: dict[str, Any],
    case_document: dict[str, Any],
    verification: dict[str, Any],
) -> None:
    proposal_turn = turn(
        client,
        text="Move it to Friday at 10am.",
        requested_at=T1,
        live=connector.read_facts(T1),
        actor=actor,
        case=case_document,
        verification=verification,
    )
    proposal = proposal_turn["proposal"]
    rejected_operation = operation_document(
        runtime, proposal=proposal, status="rejected", status_detail="validation_failed"
    )
    rejected = client.post(
        f"/v1/turns/{proposal_turn['turnId']}/results",
        json=results_submission(T5, [{"kind": "operation", "operation": rejected_operation}]),
    )
    assert rejected.status_code == 200, rejected.text
    result = rejected.json()
    assert result["resolutionClaimKind"] == "next_step"
    message = assert_valid_message(runtime, result)
    text = message["content"]["text"]
    assert "BK-" not in text
    assert "not changed" in text or "Nothing has changed" in text
    assert "moved" not in text


def test_absent_live_read_blocks_a_confirmation(
    client: TestClient,
    runtime: ContractRuntime,
    connector: FakeBookingConnector,
    actor: dict[str, Any],
    case_document: dict[str, Any],
    verification: dict[str, Any],
) -> None:
    """Without a fresh read the concierge will not confirm a price it cannot see."""
    proposal_turn = turn(
        client,
        text="Move it to Friday at 10am.",
        requested_at=T1,
        live=connector.read_facts(T1),
        actor=actor,
        case=case_document,
        verification=verification,
    )
    assert proposal_turn["kind"] == "proposal"
    body = make_request(
        text="Yes please.",
        requested_at=T2,
        live=None,
        actor=actor,
        case=case_document,
        verification=verification,
    )
    response = client.post("/v1/turns", json=body)
    assert response.status_code == 201
    result = response.json()
    assert result["kind"] == "clarification"
    assert result["confirmation"] is None
    assert result["resolutionClaimKind"] == "next_step"
    assert "re-check" in assert_valid_message(runtime, result)["content"]["text"]
