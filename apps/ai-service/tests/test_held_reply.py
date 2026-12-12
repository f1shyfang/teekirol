"""The read-only held-reply handler: one closed view, one deterministic draft, nothing written.

These are ordinary positive checks and shape refusals over the real FastAPI app: every call is
signed with the same request binding the orchestrator's client presents, so what is exercised is
the handler that app composes rather than a bypassed copy of it. Nothing here needs a database, a
network or a booking fact — the view is the whole input, and the answers are the deterministic
provider's own fixed sentences.

Every value is a synthetic fixture constant. The handler is checked for the four things a caller
depends on: the view is the allowlist and nothing else, a request it cannot serve is answered
without inventing a booking fact or claiming a change, a request for a person is a discrete
handoff outcome that claims no transfer, and the route is dark unless the process was explicitly
opted into the fixture.
"""

from __future__ import annotations

import json
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app import boundary, held_reply
from app.config import Settings
from app.contracts import ContractRuntime
from app.main import create_app

from .conftest import CASE, COMPANY

SECRET = "fixture-held-reply-secret-3c9b7e1d"
OTHER_COMPANY = "9c1d2e3f-4a5b-4c6d-8e7f-8a9b0c1d2e3f"
CONVERSATION = "77777777-0000-4000-8000-000000000001"
MESSAGE = "88888888-0000-4000-8000-000000000002"
REQUEST_ID = "11111111-2222-4333-8444-555555555555"
AT = "2026-03-04T02:20:00.000Z"
PATH = "/v1/held-replies"


def view(**overrides: Any) -> dict[str, Any]:
    """One closed held-turn view, as the orchestrator projects it."""
    body: dict[str, Any] = {
        "contractVersion": "1.0",
        "companyId": COMPANY,
        "channel": "web_chat",
        "caseId": CASE,
        "conversationId": CONVERSATION,
        "messageId": MESSAGE,
        "requestedAt": AT,
        "text": "Can you tell me what happens next?",
        "requestSummary": "Move an appointment to Friday.",
    }
    body.update(overrides)
    return body


def headers(
    payload: dict[str, Any],
    *,
    company_id: str = COMPANY,
    path: str = PATH,
    stage: str | None = None,
) -> dict[str, str]:
    """The exact headers the orchestrator's client sends for the exact bytes `post` sends.

    The client presents its configured bearer token *and* the signed tenant binding, so the fixture
    does the same: a test that omitted the bearer would exercise the service-token refusal rather
    than the handler.
    """
    body = json.dumps(payload).encode()
    issued_at = boundary.issued_at_now()
    resolved = stage or boundary.request_stage("POST", path)
    assert resolved is not None
    return {
        "content-type": "application/json",
        "authorization": f"Bearer {SECRET}",
        boundary.HEADER_COMPANY: company_id,
        boundary.HEADER_REQUEST_ID: REQUEST_ID,
        boundary.HEADER_ISSUED_AT: issued_at,
        boundary.HEADER_SIGNATURE: boundary.sign_request(
            boundary.derive_signing_key(SECRET),
            method="POST",
            path=path,
            company_id=company_id,
            request_id=REQUEST_ID,
            stage=resolved,
            issued_at=issued_at,
            body=body,
        ),
    }


def unsigned_headers() -> dict[str, str]:
    """The bearer token alone, with no request binding at all."""
    return {"content-type": "application/json", "authorization": f"Bearer {SECRET}"}


def post(client: TestClient, payload: dict[str, Any], **overrides: Any) -> Any:
    body = json.dumps(payload).encode()
    return client.post(PATH, content=body, headers=headers(payload, **overrides))


@pytest.fixture()
def client(runtime: ContractRuntime) -> TestClient:
    """A signed service that was explicitly opted into the held-reply fixture."""
    settings = Settings(service_token=SECRET, service_key=SECRET, held_reply_fixture=True)
    return TestClient(create_app(runtime=runtime, settings=settings))


def test_the_held_reply_route_has_its_own_signed_stage() -> None:
    assert boundary.request_stage("POST", PATH) == boundary.STAGE_HELD_REPLY
    assert boundary.STAGE_HELD_REPLY not in {
        boundary.STAGE_TURN,
        boundary.STAGE_TURN_READ,
        boundary.STAGE_RESULTS,
        boundary.STAGE_RESULTS_READ,
    }


def test_a_signed_view_is_answered_from_the_view_alone(client: TestClient) -> None:
    response = post(client, view())

    assert response.status_code == 200, response.text
    assert response.json() == {
        "contractVersion": "1.0",
        "kind": "reply",
        "text": held_reply.REPLY_TEXT,
    }
    # No booking fact is read and no change is claimed: the sentence is the fixed reply.
    assert "changed" in held_reply.REPLY_TEXT


def test_a_request_for_a_person_is_a_discrete_handoff_outcome(client: TestClient) -> None:
    response = post(client, view(text="Could I speak to a real person, please?"))

    assert response.status_code == 200, response.text
    draft = response.json()
    assert draft["kind"] == "request_handoff"
    assert draft["text"] == held_reply.HANDOFF_TEXT
    # The copy says what did not happen, because nothing was transferred by this service.
    assert "nothing has been transferred" in draft["text"]


def test_a_booking_change_is_declined_in_this_channel(client: TestClient) -> None:
    response = post(client, view(text="Please move my appointment to Friday at 10am."))

    assert response.status_code == 200, response.text
    draft = response.json()
    assert draft["kind"] == "declined_change"
    assert draft["text"] == held_reply.DECLINE_TEXT
    assert "nothing has been changed" in draft["text"]
    # An adviser is offered, and nothing is claimed about one: no referral is recorded or accepted here.
    assert "an adviser can help you with it" in draft["text"]


def test_a_booking_question_is_a_kind_and_never_an_invented_lookup(client: TestClient) -> None:
    response = post(client, view(text="What time is my booking?"))

    assert response.status_code == 200, response.text
    draft = response.json()
    # The outcome is the discrete `booking_status`: the orchestrator renders what a customer reads from
    # the facts it read itself, so this service answers with a kind and a placeholder, not an answer.
    assert draft["kind"] == "booking_status"
    assert draft["text"] == held_reply.BOOKING_STATUS_TEXT
    # No date, time, reference or slot is described, because this service read no record.
    assert "10:00" not in draft["text"]
    assert "2026-" not in draft["text"]


def test_a_view_with_nothing_to_answer_is_clarified(client: TestClient) -> None:
    response = post(client, view(text="hello", requestSummary=None))

    assert response.status_code == 200, response.text
    assert response.json()["kind"] == "clarification"
    assert response.json()["text"] == held_reply.CLARIFY_TEXT


@pytest.mark.parametrize(
    "payload",
    [
        # An unexpected field is how a caller would smuggle a case, a handoff or a credential in.
        {**view(), "actor": {"actorId": "not-from-this-view"}},
        {**view(), "live": {"readAt": AT}},
        # The summary is required and explicitly null when there is none; it is never defaulted.
        {key: value for key, value in view().items() if key != "requestSummary"},
        view(caseId="not-a-uuid"),
        view(conversationId=""),
        view(channel="email"),
        view(requestedAt=42),
        view(text="   "),
        view(requestSummary="x" * (boundary.MAX_SUMMARY_CODE_UNITS + 1)),
        view(text="x" * (boundary.MAX_BODY_CODE_UNITS + 1)),
    ],
)
def test_the_request_shape_is_closed(
    client: TestClient, payload: dict[str, Any]
) -> None:
    response = post(client, payload)

    assert response.status_code == 422, response.text
    assert response.json()["detail"]["code"] in {
        "invalid_request_shape",
        "empty_text",
        "body_too_large",
    }


def test_the_signature_binds_the_tenant_and_the_stage(client: TestClient) -> None:
    # A view that names another company than the one the signature covers is refused, not re-scoped.
    response = post(client, view(companyId=OTHER_COMPANY))
    assert response.status_code == 422, response.text
    assert response.json()["detail"]["code"] == "invalid_request_shape"

    # An unsigned call is refused before the view is read at all: the bearer alone is not a binding.
    unsigned = client.post(PATH, content=json.dumps(view()).encode(), headers=unsigned_headers())
    assert unsigned.status_code == 401
    assert unsigned.json()["detail"]["code"] == "unauthenticated"

    # A signature obtained for a turn cannot be presented on the held-reply route.
    wrong_stage = post(client, view(), stage=boundary.STAGE_TURN)
    assert wrong_stage.status_code == 401
    assert wrong_stage.json()["detail"]["code"] == "unauthenticated"


def test_the_handler_is_dark_without_the_fixture_opt_in(runtime: ContractRuntime) -> None:
    settings = Settings(service_token=SECRET, service_key=SECRET)
    with TestClient(create_app(runtime=runtime, settings=settings)) as dark:
        response = post(dark, view())

    assert response.status_code == 404
    assert response.json()["detail"]["code"] == "held_reply_unavailable"


def test_the_route_requires_a_signed_binding_even_in_keyless_local_mode(
    runtime: ContractRuntime,
) -> None:
    # A test-only app may accept unsigned message calls; a held-reply view is customer text whose
    # publication is decided under one tenant's revision, so it still needs the signed binding.
    settings = Settings(
        service_token=SECRET,
        service_key=SECRET,
        held_reply_fixture=True,
        allow_unauthenticated_local=True,
    )
    with TestClient(create_app(runtime=runtime, settings=settings)) as lenient:
        response = lenient.post(
            PATH, content=json.dumps(view()).encode(), headers=unsigned_headers()
        )

    assert response.status_code == 401
    assert response.json()["detail"]["code"] == "unauthenticated"


def test_a_configured_company_is_enforced_rather_than_re_scoped(
    runtime: ContractRuntime,
) -> None:
    settings = Settings(
        service_token=SECRET,
        service_key=SECRET,
        held_reply_fixture=True,
        company_id=OTHER_COMPANY,
    )
    with TestClient(create_app(runtime=runtime, settings=settings)) as bound:
        response = post(bound, view())

    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "invalid_request_shape"


def test_the_provider_must_be_the_local_deterministic_one(runtime: ContractRuntime) -> None:
    settings = Settings(
        service_token=SECRET,
        service_key=SECRET,
        held_reply_fixture=True,
        provider="hosted",
    )
    with TestClient(create_app(runtime=runtime, settings=settings)) as strict:
        response = post(strict, view())

    assert response.status_code == 400
    assert response.json()["detail"]["code"] == "provider_unavailable"
