"""The identity and authority predicates, pinned to the shared fixtures.

`app/authority.py` implements the small rules from `packages/shared-types/src` that this
service has to apply before it may read, propose or confirm. The fixtures are the shared
truth for those rules, so a change in the contracts shows up here.
"""

from __future__ import annotations

import copy

from app import authority
from app.contracts import ContractRuntime


def test_the_fixture_actor_may_write_the_fixture_booking(runtime: ContractRuntime) -> None:
    actor = runtime.fixture("valid/actor.customer-booking.json")
    case = runtime.fixture("valid/case.booking-change-open.json")
    booking_id = case["request"]["details"]["bookingId"]
    assert authority.is_identity_established(actor) is True
    assert authority.has_authority(actor, "booking", booking_id, "write") is True
    assert authority.has_authority_for_case(actor, "booking", booking_id, case["caseId"], "write") is True
    assert authority.has_authority(actor, "booking", booking_id, "approve") is False


def test_case_level_grant_covers_the_resource(runtime: ContractRuntime) -> None:
    actor = runtime.fixture("valid/actor.customer-booking.json")
    case = runtime.fixture("valid/case.booking-change-open.json")
    booking_id = case["request"]["details"]["bookingId"]
    case_granted = copy.deepcopy(actor)
    case_granted["authorities"] = [
        {"resourceType": "case", "resourceId": case["caseId"], "permissions": ["read", "write"]}
    ]
    assert authority.has_authority_for_case(case_granted, "booking", booking_id, case["caseId"], "write")
    assert not authority.has_authority(case_granted, "booking", booking_id, "write")


def test_contact_evidence_is_not_an_identity(runtime: ContractRuntime) -> None:
    actor = runtime.fixture("valid/actor.customer-booking.json")
    weak = copy.deepcopy(actor)
    weak["identityAssurance"] = "contact_evidence"
    assert authority.is_identity_established(weak) is False


def test_verification_authorises_only_inside_its_scope_and_window(runtime: ContractRuntime) -> None:
    verification = runtime.fixture("valid/verification.succeeded-booking.json")
    assert authority.verification_authorizes(verification, "2026-03-04T02:16:00.000Z", "booking.update")
    assert not authority.verification_authorizes(verification, "2026-03-04T04:00:00.000Z", "booking.update")
    assert not authority.verification_authorizes(verification, "2026-03-04T02:16:00.000Z", "refund.issue")

    failed = copy.deepcopy(verification)
    failed["status"] = "failed"
    assert not authority.verification_authorizes(failed, "2026-03-04T02:16:00.000Z", "booking.update")

    exhausted = copy.deepcopy(verification)
    exhausted["attempts"] = {"used": 4, "limit": 3}
    assert not authority.verification_authorizes(exhausted, "2026-03-04T02:16:00.000Z", "booking.update")


def test_verification_scope_is_the_booking_under_discussion(runtime: ContractRuntime) -> None:
    verification = runtime.fixture("valid/verification.succeeded-booking.json")
    booking_id = verification["scope"]["resourceId"]
    assert authority.verification_covers(verification, "booking", booking_id)
    assert not authority.verification_covers(verification, "booking", "9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a")
    assert not authority.verification_covers(verification, "payment", booking_id)


def test_an_operator_owner_pauses_automation(runtime: ContractRuntime) -> None:
    case = runtime.fixture("valid/case.booking-change-open.json")
    assert authority.case_is_automation_paused(case) is False

    operator_owned = copy.deepcopy(case)
    operator_owned["owner"] = {
        "kind": "operator",
        "ownerId": "eeeeeeee-0000-4000-8000-000000000001",
        "claimedAt": "2026-03-04T02:15:30.000Z",
        "claimVersion": 2,
        "automationPaused": True,
    }
    assert authority.case_is_automation_paused(operator_owned) is True

    handoff = runtime.fixture("valid/handoff.operator-accepted.json")
    assert authority.handoff_owns_case(handoff) is True
    assert authority.case_is_automation_paused(case, handoff) is True
