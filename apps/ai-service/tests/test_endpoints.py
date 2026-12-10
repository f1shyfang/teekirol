"""The HTTP surface integration (assignment J) consumes.

The request/result pair is the contract: create a turn, then report verified results for
it. These tests pin the status codes and the error shapes J has to handle.
"""

from __future__ import annotations

import copy
import uuid
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.contracts import ContractRuntime, ContractUnavailable
from app.fakes.booking import FakeBookingConnector
from app.main import create_app
from app.models import CLAIM_KINDS
from app.service import ConversationService

from .conftest import (
    CASE,
    COMPANY,
    FRIDAY_10,
    make_request,
    operation_document,
    results_submission,
    turn,
)

T1 = "2026-03-04T02:16:00.000Z"
T2 = "2026-03-04T02:16:30.000Z"
T3 = "2026-03-04T02:18:00.000Z"


def test_health_is_unchanged(client: TestClient) -> None:
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_contract_runtime_is_reported(client: TestClient) -> None:
    response = client.get("/v1/contracts")
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok"
    assert body["contractVersion"] == "1.0"
    assert body["fixtureCount"] >= 39
    assert body["provider"] == "deterministic"


def test_service_reports_unavailable_contracts_without_breaking_health(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def unavailable(_: str | None = None) -> None:
        raise ContractUnavailable("no contract package in this image")

    monkeypatch.setattr("app.main.load_runtime", unavailable)
    app = create_app(settings=Settings(allow_unauthenticated_local=True))
    with TestClient(app) as client:
        assert client.get("/health").json() == {"status": "ok"}
        described = client.get("/v1/contracts").json()
        assert described["status"] == "unavailable"
        body = make_request(
            text="When is my booking?",
            requested_at=T1,
            live=None,
            actor={},
            case={},
        )
        refused = client.post("/v1/turns", json=body)
        assert refused.status_code == 503
        assert refused.json()["detail"]["code"] == "contract_runtime_unavailable"


def test_a_malformed_contract_document_is_rejected_before_anything_happens(
    client: TestClient,
    actor: dict[str, Any],
    case_document: dict[str, Any],
    verification: dict[str, Any],
) -> None:
    broken_actor = copy.deepcopy(actor)
    broken_actor.pop("authorities")
    body = make_request(
        text="When is my booking?",
        requested_at=T1,
        live=None,
        actor=broken_actor,
        case=case_document,
        verification=verification,
    )
    response = client.post("/v1/turns", json=body)
    assert response.status_code == 422
    detail = response.json()["detail"]
    assert detail["code"] == "contract_violation"
    assert detail["schema"] == "actor"


def test_turn_result_shape_is_usable_by_the_orchestrator(
    client: TestClient,
    runtime: ContractRuntime,
    connector: FakeBookingConnector,
    actor: dict[str, Any],
    case_document: dict[str, Any],
    verification: dict[str, Any],
) -> None:
    result = turn(
        client,
        text="Move it to Friday at 10am.",
        requested_at=T1,
        live=connector.read_facts(T1),
        actor=actor,
        case=case_document,
        verification=verification,
    )
    assert set(result) >= {
        "contractVersion",
        "turnId",
        "caseId",
        "kind",
        "evaluatedAt",
        "intent",
        "customerMessage",
        "offers",
        "proposal",
        "confirmation",
        "resolutionClaimKind",
        "grounding",
    }
    assert result["contractVersion"] == "1.0"
    assert result["caseId"] == CASE
    assert result["resolutionClaimKind"] in CLAIM_KINDS
    assert result["proposal"]["parameters"]["toSlot"] == FRIDAY_10
    assert runtime.violations("outbound-message", result["customerMessage"]) == []

    fetched = client.get(f"/v1/turns/{result['turnId']}")
    assert fetched.status_code == 200
    assert fetched.json() == result


def test_unknown_turn_is_a_404(client: TestClient) -> None:
    missing = str(uuid.uuid4())
    assert client.get(f"/v1/turns/{missing}").status_code == 404
    response = client.post(f"/v1/turns/{missing}/results", json=results_submission(T3, []))
    assert response.status_code == 422  # results is empty, which the envelope rejects
    response = client.post(
        f"/v1/turns/{missing}/results",
        json=results_submission(T3, [{"kind": "booking_read", "facts": {}}]),
    )
    assert response.status_code == 404
    assert response.json()["detail"]["code"] == "turn_not_found"
    assert client.get(f"/v1/turns/{missing}/results").status_code == 404


def test_unknown_provider_is_refused(
    client: TestClient,
    connector: FakeBookingConnector,
    actor: dict[str, Any],
    case_document: dict[str, Any],
    verification: dict[str, Any],
) -> None:
    body = make_request(
        text="When is my booking?",
        requested_at=T1,
        live=connector.read_facts(T1),
        actor=actor,
        case=case_document,
        verification=verification,
        provider={"name": "hosted-model"},
    )
    response = client.post("/v1/turns", json=body)
    assert response.status_code == 400
    assert response.json()["detail"]["code"] == "provider_unavailable"


def test_a_connector_response_without_an_operation_id_is_refused(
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
    operation_key = f"booking.change-{CASE[:8]}-20260306"
    response = connector.execute(
        invocation_id=str(uuid.uuid4()),
        case_id=CASE,
        company_id=COMPANY,
        operation_id="ffffffff-0000-4000-8000-000000000001",
        operation_key=operation_key,
        parameters=proposal["parameters"],
        observed_at=T2,
    )
    refused = client.post(
        f"/v1/turns/{proposal_turn['turnId']}/results",
        json=results_submission(
            T2, [{"kind": "connector_response", "response": response, "caseId": CASE}]
        ),
    )
    assert refused.status_code == 422
    assert refused.json()["detail"]["code"] == "missing_operation_id"


def test_a_result_for_another_case_cannot_answer_for_this_one(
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
    other_case_operation = operation_document(
        runtime,
        proposal=proposal_turn["proposal"],
        status="confirmed",
        status_detail="dispatched",
        reference="BK-88213",
    )
    other_case_operation["caseId"] = "12121212-0000-4000-8000-0000000000cc"
    refused = client.post(
        f"/v1/turns/{proposal_turn['turnId']}/results",
        json=results_submission(T3, [{"kind": "operation", "operation": other_case_operation}]),
    )
    assert refused.status_code == 422
    assert refused.json()["detail"]["code"] == "case_mismatch"


def test_results_are_listed_for_the_turn(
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
    operation = operation_document(
        runtime,
        proposal=proposal_turn["proposal"],
        status="confirmed",
        status_detail="dispatched",
        reference="BK-88213",
    )
    posted = client.post(
        f"/v1/turns/{proposal_turn['turnId']}/results",
        json=results_submission(T3, [{"kind": "operation", "operation": operation}]),
    )
    assert posted.status_code == 200
    listed = client.get(f"/v1/turns/{proposal_turn['turnId']}/results").json()
    assert listed["turnId"] == proposal_turn["turnId"]
    assert [outcome["status"] for outcome in listed["outcomes"]] == ["confirmed"]
    assert len(listed["replies"]) == 1
    assert listed["replies"][0]["resolutionClaim"]["kind"] == "action_confirmed"


def test_service_and_runtime_can_be_injected(
    runtime: ContractRuntime,
    service: ConversationService,
) -> None:
    app = create_app(runtime=runtime, settings=Settings(allow_unauthenticated_local=True))
    with TestClient(app) as client:
        assert client.get("/health").status_code == 200
        assert client.get("/v1/contracts").json()["status"] == "ok"
    assert service.runtime is runtime
