"""The AI service consumes `packages/shared-types`; it does not restate it.

These tests are the evidence that both runtimes agree: the whole shared fixture manifest
gets the verdict it declares, the parameter digest this service computes is the digest in
the shared fixtures, and the documents the service produces carry a schema-clean shape.
"""

from __future__ import annotations

import copy

import pytest

from app.contracts import ContractRuntime, ContractViolation
from app.proposals import build_confirmation, build_proposal

from .conftest import BOOKING, CASE, COMPANY, FRIDAY_10


def test_every_shared_fixture_gets_the_verdict_it_declares(runtime: ContractRuntime) -> None:
    manifest = runtime.manifest()
    assert manifest["contractVersion"] == "1.0"
    checked = 0
    for entry in manifest["fixtures"]:
        document = runtime.fixture(entry["path"])
        codes = runtime.violation_codes(entry["schema"], document)
        if entry["expect"]["valid"]:
            assert codes == [], f"{entry['id']} should be valid, tripped {codes}"
        else:
            assert entry["expect"]["code"] in codes, (
                f"{entry['id']} should trip {entry['expect']['code']}, tripped {codes}"
            )
        checked += 1
    assert checked == len(manifest["fixtures"])
    assert checked >= 39


def test_parameter_digest_matches_the_shared_fixture(runtime: ContractRuntime) -> None:
    proposal = runtime.fixture("valid/action-proposal.confirmed-booking.json")
    execute_request = runtime.fixture("valid/connector-request.execute-booking.json")
    assert runtime.parameters_digest(proposal["parameters"]) == proposal["parametersDigest"]
    assert runtime.parameters_digest(execute_request["payload"]) == proposal["parametersDigest"]
    confirmation = runtime.fixture("valid/confirmation.booking-change.json")
    assert confirmation["parametersDigest"] == proposal["parametersDigest"]


def test_a_later_contract_major_is_rejected(runtime: ContractRuntime) -> None:
    actor = runtime.fixture("valid/actor.customer-booking.json")
    future = copy.deepcopy(actor)
    future["contractVersion"] = "2.0"
    assert runtime.violations("actor", future)


def test_verification_secrets_are_found_in_parameters(runtime: ContractRuntime) -> None:
    parameters = {"bookingId": "1f2e3d4c-5b6a-4978-8a9b-0c1e3f405165", "otp": "123456"}
    assert runtime.forbidden_paths({"parameters": parameters}) == ["$.parameters.otp"]
    with pytest.raises(ContractViolation) as error:
        build_proposal(
            runtime,
            case_id=CASE,
            company_id=COMPANY,
            parameters=parameters,
            proposed_at="2026-03-04T02:16:00.000Z",
        )
    assert "forbidden_verification_secrets" in " ".join(error.value.errors)


def test_proposal_and_confirmation_built_here_are_schema_clean(runtime: ContractRuntime) -> None:
    parameters = {
        "bookingId": BOOKING,
        "serviceId": "2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d",
        "fromSlot": {"date": "2026-03-05", "startTime": "09:00"},
        "toSlot": dict(FRIDAY_10),
        "feeMinor": 1500,
        "currency": "AUD",
    }
    proposal = build_proposal(
        runtime,
        case_id=CASE,
        company_id=COMPANY,
        parameters=parameters,
        proposed_at="2026-03-04T02:16:00.000Z",
    )
    assert runtime.violations("action-proposal", proposal) == []
    assert proposal["parametersDigest"] == runtime.parameters_digest(parameters)
    confirmation = build_confirmation(
        runtime,
        proposal=proposal,
        actor_id="aaaaaaaa-0000-4000-8000-000000000001",
        channel="web_chat",
        confirmed_at="2026-03-04T02:17:00.000Z",
        material_effects=["A change fee of AUD 15.00 applies."],
    )
    assert runtime.violations("confirmation", confirmation) == []
    assert confirmation["parametersDigest"] == proposal["parametersDigest"]


def test_a_rejected_operation_with_a_reference_is_not_accepted(runtime: ContractRuntime) -> None:
    """The shared contract, not this service, owns this rule; the service relies on it."""
    rejected = runtime.fixture("valid/operation.rejected-booking.json")
    broken = copy.deepcopy(rejected)
    broken["externalReference"] = "BK-88213"
    assert "operation_outcome_consistency" in runtime.violation_codes("operation", broken)
