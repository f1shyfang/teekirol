"""The conversation-service boundary: request binding, screening and tenant scoping.

These tests exercise the direct entry points the way an attacker would: without a signature,
with another tenant's signature, with a body that names a different company, with a body that is
one code unit over the ceiling, and with a turn id from another company. Each one has to be
refused before anything is stored or returned, and every refusal has to be free of the input.

The signature fixture is shared with `packages/guardrails/test/boundary.test.ts`, so the two
runtimes agree on the key derivation, the signed message and the UTF-16 arithmetic.
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app import boundary
from app.candidates import screen_candidate
from app.config import Settings
from app.contracts import ContractRuntime
from app.main import create_app
from app.store import ConversationStore

from .conftest import CASE, COMPANY, make_request

T1 = "2026-03-04T02:16:00.000Z"
OTHER_COMPANY = "9c1d2e3f-4a5b-4c6d-8e7f-8a9b0c1d2e3f"
SECRET = "fixture-service-token-2f7c1d9a4b"
REQUEST_ID = "11111111-2222-4333-8444-555555555555"

FIXTURE_PATH = (
    Path(__file__).resolve().parents[3]
    / "packages"
    / "shared-types"
    / "fixtures"
    / "boundary"
    / "v1"
    / "boundary-cases.json"
)


def load_fixture() -> dict[str, Any]:
    return json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))


def fixture_text(entry: dict[str, Any]) -> str:
    repeat = entry.get("repeat")
    if repeat is not None:
        return str(repeat["text"]) * int(repeat["count"])
    return str(entry.get("text", ""))


@pytest.fixture()
def signed_client(runtime: ContractRuntime) -> TestClient:
    """A client for a service that does require a bound tenant."""
    settings = Settings(service_token=SECRET, service_key=SECRET)
    return TestClient(create_app(runtime=runtime, settings=settings))


def signed_headers(
    *,
    method: str,
    path: str,
    body: bytes,
    company_id: str = COMPANY,
    issued_at: str | None = None,
    secret: str = SECRET,
    request_id: str = REQUEST_ID,
    stage: str | None = None,
) -> dict[str, str]:
    key = boundary.derive_signing_key(secret)
    issued = issued_at or boundary.issued_at_now()
    resolved_stage = stage or boundary.request_stage(method, path)
    assert resolved_stage is not None
    return {
        "authorization": f"Bearer {secret}",
        boundary.HEADER_COMPANY: company_id,
        boundary.HEADER_REQUEST_ID: request_id,
        boundary.HEADER_ISSUED_AT: issued,
        boundary.HEADER_SIGNATURE: boundary.sign_request(
            key,
            method=method,
            path=path,
            company_id=company_id,
            request_id=request_id,
            stage=resolved_stage,
            issued_at=issued,
            body=body,
        ),
    }


# -- the shared fixture -------------------------------------------------------


def test_the_shared_signature_fixture_verifies_here() -> None:
    fixture = load_fixture()
    assert fixture["keyDomain"] == boundary.KEY_DOMAIN
    assert fixture["messageDomain"] == boundary.MESSAGE_DOMAIN
    assert fixture["maxClockSkewSeconds"] == boundary.MAX_CLOCK_SKEW_SECONDS
    assert fixture["maxBodyCodeUnits"] == boundary.MAX_BODY_CODE_UNITS
    key = boundary.derive_signing_key(fixture["secret"])
    for entry in fixture["signatures"]:
        assert (
            boundary.sign_request(
                key,
                method=entry["method"],
                path=entry["path"],
                company_id=entry["companyId"],
                request_id=entry["requestId"],
                stage=entry["stage"],
                issued_at=entry["issuedAt"],
                body=entry["body"].encode("utf-8"),
            )
            == entry["signature"]
        ), entry["name"]


def test_the_shared_code_unit_fixture_agrees() -> None:
    for entry in load_fixture()["codeUnits"]:
        assert boundary.utf16_length(fixture_text(entry)) == entry["units"], entry["name"]


def test_the_shared_screening_fixture_agrees() -> None:
    for entry in load_fixture()["screening"]:
        text = fixture_text(entry)
        refusal = boundary.screen_turn(
            {"companyId": COMPANY, "text": text, "channel": "web_chat", "sender": {"address": "s"}}
        )
        if entry["expect"] == "allow":
            assert refusal is None, entry["name"]
        else:
            assert refusal is not None and refusal.code == entry["expect"], entry["name"]


# -- authentication -----------------------------------------------------------


def test_a_signed_request_is_accepted_and_scoped_to_its_tenant() -> None:
    key = boundary.derive_signing_key(SECRET)
    issued = boundary.issued_at_now()
    headers = signed_headers(method="POST", path="/v1/turns", body=b"{}", issued_at=issued)
    binding, refusal = boundary.authenticate(
        headers, method="POST", path="/v1/turns", stage=boundary.STAGE_TURN, body=b"{}", key=key
    )
    assert refusal is None
    assert binding is not None and binding.signed is True
    assert binding.company_id == COMPANY.lower()


def test_a_signature_for_another_tenant_or_path_is_refused() -> None:
    key = boundary.derive_signing_key(SECRET)
    issued = boundary.issued_at_now()
    headers = signed_headers(method="POST", path="/v1/turns", body=b"{}", issued_at=issued)

    wrong_path, refusal = boundary.authenticate(
        headers,
        method="POST",
        path="/v1/turns/x/results",
        stage=boundary.STAGE_RESULTS,
        body=b"{}",
        key=key,
    )
    assert wrong_path is None and refusal is not None and refusal.status == 401

    wrong_body, refusal = boundary.authenticate(
        headers,
        method="POST",
        path="/v1/turns",
        stage=boundary.STAGE_TURN,
        body=b'{"text":"other"}',
        key=key,
    )
    assert wrong_body is None and refusal is not None

    wrong_method, refusal = boundary.authenticate(
        headers, method="GET", path="/v1/turns", stage=boundary.STAGE_TURN, body=b"{}", key=key
    )
    assert wrong_method is None and refusal is not None


def test_an_expired_or_future_binding_is_refused() -> None:
    key = boundary.derive_signing_key(SECRET)
    now = datetime.now(timezone.utc)
    for issued in (
        boundary.issued_at_now(now - timedelta(seconds=boundary.MAX_CLOCK_SKEW_SECONDS + 5)),
        boundary.issued_at_now(now + timedelta(seconds=boundary.MAX_CLOCK_SKEW_SECONDS + 5)),
    ):
        headers = signed_headers(method="POST", path="/v1/turns", body=b"{}", issued_at=issued)
        binding, refusal = boundary.authenticate(
            headers, method="POST", path="/v1/turns", stage=boundary.STAGE_TURN, body=b"{}", key=key
        )
        assert binding is None and refusal is not None and refusal.status == 401


def test_an_unsigned_request_is_refused_when_a_key_is_configured(
    signed_client: TestClient, actor: dict[str, Any], case_document: dict[str, Any]
) -> None:
    body = make_request(text="When is my booking?", requested_at=T1, live=None, actor=actor, case=case_document)
    response = signed_client.post("/v1/turns", json=body)
    assert response.status_code == 401
    assert response.json()["detail"]["code"] == "unauthenticated"


def test_a_normal_start_with_no_credential_refuses_every_message_call(
    runtime: ContractRuntime, actor: dict[str, Any], case_document: dict[str, Any]
) -> None:
    """`Settings()` is what a plain `python -m app` start uses: it must accept nothing.

    The bearer token is not required to reach this state — a service with no credential at all
    has nothing that can authenticate a tenant, so a message call is refused before its body is
    validated rather than scoped by a body field.
    """
    body = make_request(text="When is my booking?", requested_at=T1, live=None, actor=actor, case=case_document)
    with TestClient(create_app(runtime=runtime, settings=Settings())) as client:
        assert client.get("/health").status_code == 200
        created = client.post("/v1/turns", json=body)
        assert created.status_code == 503
        assert created.json()["detail"]["code"] == "request_binding_unavailable"
        read = client.get(f"/v1/turns/{CASE}", headers={boundary.HEADER_COMPANY: COMPANY})
        assert read.status_code == 503
        results = client.post(f"/v1/turns/{CASE}/results", json={})
        assert results.status_code == 503


def test_rewriting_the_request_id_header_breaks_the_binding(
    signed_client: TestClient, actor: dict[str, Any], case_document: dict[str, Any]
) -> None:
    body = make_request(text="When is my booking?", requested_at=T1, live=None, actor=actor, case=case_document)
    raw = json.dumps(body).encode("utf-8")
    headers = signed_headers(method="POST", path="/v1/turns", body=raw)
    headers["content-type"] = "application/json"
    rewritten = {**headers, boundary.HEADER_REQUEST_ID: "99999999-8888-4777-8666-555555555555"}
    response = signed_client.post("/v1/turns", content=raw, headers=rewritten)
    assert response.status_code == 401
    assert response.json()["detail"]["code"] == "unauthenticated"


def test_a_signature_for_another_logical_stage_is_refused() -> None:
    key = boundary.derive_signing_key(SECRET)
    headers = signed_headers(method="POST", path="/v1/turns", body=b"{}")
    # The same path signed as a results call cannot be presented as a turn.
    binding, refusal = boundary.authenticate(
        headers,
        method="POST",
        path="/v1/turns",
        stage=boundary.STAGE_RESULTS,
        body=b"{}",
        key=key,
    )
    assert binding is None and refusal is not None and refusal.status == 401


def test_a_compressed_request_is_refused_before_its_body_is_read(signed_client: TestClient) -> None:
    response = signed_client.post(
        "/v1/turns",
        content=b"{}",
        headers={
            "content-type": "application/json",
            "content-encoding": "gzip",
            boundary.HEADER_COMPANY: COMPANY,
            boundary.HEADER_REQUEST_ID: REQUEST_ID,
            boundary.HEADER_ISSUED_AT: boundary.issued_at_now(),
            boundary.HEADER_SIGNATURE: "v1=00",
        },
    )
    assert response.status_code == 415
    assert response.json()["detail"]["code"] == "unsupported_encoding"


def test_the_body_cannot_select_another_tenant(
    signed_client: TestClient, actor: dict[str, Any], case_document: dict[str, Any]
) -> None:
    body = make_request(text="When is my booking?", requested_at=T1, live=None, actor=actor, case=case_document)
    body["companyId"] = OTHER_COMPANY
    raw = json.dumps(body).encode("utf-8")
    headers = signed_headers(method="POST", path="/v1/turns", body=raw)
    headers["content-type"] = "application/json"
    response = signed_client.post("/v1/turns", content=raw, headers=headers)
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "invalid_request_shape"


def test_a_signed_turn_is_stored_under_its_tenant_and_read_back(
    signed_client: TestClient,
    connector: Any,
    actor: dict[str, Any],
    case_document: dict[str, Any],
) -> None:
    body = make_request(
        text="When is my booking?",
        requested_at=T1,
        live=connector.read_facts(T1),
        actor=actor,
        case=case_document,
    )
    raw = json.dumps(body).encode("utf-8")
    headers = signed_headers(method="POST", path="/v1/turns", body=raw)
    headers["content-type"] = "application/json"
    created = signed_client.post("/v1/turns", content=raw, headers=headers)
    assert created.status_code == 201, created.text
    turn_id = created.json()["turnId"]

    read_path = f"/v1/turns/{turn_id}"
    read = signed_client.get(read_path, headers=signed_headers(method="GET", path=read_path, body=b""))
    assert read.status_code == 200
    assert read.json()["turnId"] == turn_id

    # The same id, signed for another company, is not found rather than read across tenants.
    other = signed_client.get(
        read_path,
        headers=signed_headers(method="GET", path=read_path, body=b"", company_id=OTHER_COMPANY),
    )
    assert other.status_code == 404


# -- shape and content --------------------------------------------------------


def test_one_code_unit_over_the_ceiling_is_refused_without_echo(
    client: TestClient, actor: dict[str, Any], case_document: dict[str, Any]
) -> None:
    sentinel = "sentinel-" + "x" * (boundary.MAX_BODY_CODE_UNITS - 8)
    oversized = sentinel + "yyyy"
    body = make_request(text=oversized, requested_at=T1, live=None, actor=actor, case=case_document)
    response = client.post("/v1/turns", json=body)
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "body_too_large"
    assert "sentinel" not in response.text


def test_empty_text_is_refused_without_creating_a_turn(
    client: TestClient, actor: dict[str, Any], case_document: dict[str, Any]
) -> None:
    body = make_request(text="   ", requested_at=T1, live=None, actor=actor, case=case_document)
    response = client.post("/v1/turns", json=body)
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "empty_text"


def test_an_unknown_field_is_refused_before_it_reaches_the_service(
    client: TestClient, actor: dict[str, Any], case_document: dict[str, Any]
) -> None:
    body = make_request(text="When is my booking?", requested_at=T1, live=None, actor=actor, case=case_document)
    body["routingAddress"] = "guest@example.invalid"
    response = client.post("/v1/turns", json=body)
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "invalid_request_shape"
    assert "guest@example.invalid" not in response.text


def test_a_validation_failure_never_echoes_the_submitted_value(
    client: TestClient, actor: dict[str, Any], case_document: dict[str, Any]
) -> None:
    body = make_request(text="When is my booking?", requested_at=T1, live=None, actor=actor, case=case_document)
    body["requestedAt"] = {"sentinel": "leak-me-not"}
    response = client.post("/v1/turns", json=body)
    assert response.status_code == 422
    assert "leak-me-not" not in response.text
    assert response.json()["detail"]["code"] == "invalid_request_shape"


def test_raw_artifacts_and_credentials_are_dropped_from_the_projection() -> None:
    projected = boundary.project_turn(
        {
            "companyId": COMPANY,
            "text": "hello",
            "contentType": "text",
            "live": {
                "booking": {"bookingId": CASE},
                "audio": "AAAA",
                "availability": [{"slot": {"date": "2026-03-06"}, "card_number": "4111111111111111"}],
            },
            "operations": [{"operationId": CASE, "rawText": "keep out"}],
        }
    )
    assert "audio" not in projected["live"]
    assert "card_number" not in projected["live"]["availability"][0]
    assert "rawText" not in projected["operations"][0]
    # The credential pattern is the shared one: an exact forbidden key name, not a prefix match.
    assert boundary.project_structured({"pin": "1234", "note": "keep"}) == {"note": "keep"}


# -- generated candidates -----------------------------------------------------


def test_a_generated_candidate_is_redacted_before_it_is_cached() -> None:
    assert screen_candidate("Send the options to guest@example.invalid").text == "Send the options to [email]"
    assert screen_candidate("Call 0412 345 678 to confirm.").text == "Call [phone] to confirm."
    blocked_card = screen_candidate("Card 4111 1111 1111 1111 please")
    assert blocked_card.ok is False and blocked_card.code == "payment_credential"
    blocked_secret = screen_candidate("Your verification code is 483920")
    assert blocked_secret.ok is False and blocked_secret.code == "verification_secret"
    assert screen_candidate("[email]").code == "content_only_placeholders"


# -- the store ----------------------------------------------------------------


def test_the_store_keeps_two_tenants_apart() -> None:
    store = ConversationStore()
    body = make_request(text="When is my booking?", requested_at=T1, live=None, actor={}, case={})
    assert body["companyId"] == COMPANY
    # A turn id from another tenant is never returned for this one.
    from app.models import TurnResult

    result = TurnResult(
        turnId="aaaaaaaa-0000-4000-8000-0000000000aa",
        caseId=CASE,
        kind="reply",
        evaluatedAt=T1,
        intent={"kind": "not_interpreted"},
        grounding={"provider": "deterministic"},
    )
    store.save_turn(result, company_id=COMPANY)
    assert store.get_turn(COMPANY, result.turnId) is not None
    assert store.get_turn(OTHER_COMPANY, result.turnId) is None
    # With no authenticated tenant at all, an id held once is still answerable.
    assert store.get_turn(None, result.turnId) is not None
