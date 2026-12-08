"""The deterministic booking fake used for local integration.

Assignments G and E own the real connector and dispatch; this fake exists so the
conversation slice can be replayed offline. Its guarantees are the ones the shared
connector contract publishes: an idempotent write per operation key and a lookup that can
settle a key after a timeout.
"""

from __future__ import annotations

from app.contracts import ContractRuntime
from app.fakes.booking import FakeBookingConnector
from app.models import Slot

from .conftest import BOOKING, CASE, COMPANY, FRIDAY_10, FRIDAY_1430, booking_facts

OPERATION_ID = "ffffffff-0000-4000-8000-000000000001"
OPERATION_KEY = "booking.change-6b6a5f4e-20260306-1"
PARAMETERS = {
    "bookingId": BOOKING,
    "serviceId": "2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d",
    "fromSlot": {"date": "2026-03-05", "startTime": "09:00"},
    "toSlot": dict(FRIDAY_10),
    "feeMinor": 1500,
    "currency": "AUD",
}


def execute(connector: FakeBookingConnector, *, key: str = OPERATION_KEY, observed_at: str) -> dict:
    return connector.execute(
        invocation_id="55555555-0000-4000-8000-000000000002",
        case_id=CASE,
        company_id=COMPANY,
        operation_id=OPERATION_ID,
        operation_key=key,
        parameters=PARAMETERS,
        observed_at=observed_at,
    )


def test_read_returns_contract_valid_facts(runtime: ContractRuntime) -> None:
    connector = FakeBookingConnector(runtime, facts=booking_facts())
    facts = connector.read_facts("2026-03-04T02:16:00.000Z")
    assert facts.booking.bookingId == BOOKING
    assert [entry.slot for entry in facts.availability] == [Slot(**FRIDAY_10), Slot(**FRIDAY_1430)]
    response = connector.read(
        invocation_id="55555555-0000-4000-8000-000000000001",
        case_id=CASE,
        company_id=COMPANY,
        observed_at=facts.readAt,
    )
    assert runtime.violations("connector-response", response) == []


def test_the_same_operation_key_returns_the_first_outcome(runtime: ContractRuntime) -> None:
    """Two channels confirming: the fake cannot apply the change twice."""
    connector = FakeBookingConnector(runtime, facts=booking_facts())
    first = execute(connector, observed_at="2026-03-04T02:18:00.000Z")
    second = execute(connector, observed_at="2026-03-04T02:18:05.000Z")
    assert first["status"] == "ok"
    assert first["externalReference"] == second["externalReference"]
    assert runtime.violations("connector-response", first) == []
    assert runtime.violations("connector-response", second) == []


def test_a_timeout_is_settled_by_looking_up_the_same_key(runtime: ContractRuntime) -> None:
    connector = FakeBookingConnector(runtime, facts=booking_facts())
    connector.timeout_next_write(OPERATION_KEY)
    timeout = execute(connector, observed_at="2026-03-04T02:18:00.000Z")
    assert timeout["status"] == "unknown"
    assert "externalReference" not in timeout
    assert timeout["error"]["retryable"] is False

    lookup = connector.lookup(
        invocation_id="55555555-0000-4000-8000-000000000003",
        operation_key=OPERATION_KEY,
        observed_at="2026-03-04T02:19:00.000Z",
    )
    assert runtime.violations("connector-response", lookup) == []
    assert lookup["lookup"]["found"] is True
    assert lookup["lookup"]["status"] == "confirmed"
    assert lookup["lookup"]["externalReference"].startswith("BK-")


def test_a_lookup_for_an_unseen_key_reports_nothing_was_written(runtime: ContractRuntime) -> None:
    connector = FakeBookingConnector(runtime, facts=booking_facts())
    lookup = connector.lookup(
        invocation_id="55555555-0000-4000-8000-000000000004",
        operation_key="booking.change-unseen-1",
        observed_at="2026-03-04T02:19:00.000Z",
    )
    assert runtime.violations("connector-response", lookup) == []
    assert lookup["lookup"]["found"] is False
    assert "externalReference" not in lookup["lookup"]


def test_a_rejection_carries_no_reference(runtime: ContractRuntime) -> None:
    connector = FakeBookingConnector(runtime, facts=booking_facts())
    connector.reject_next_write(OPERATION_KEY)
    rejected = execute(connector, observed_at="2026-03-04T02:18:00.000Z")
    assert rejected["status"] == "rejected"
    assert "externalReference" not in rejected
    assert runtime.violations("connector-response", rejected) == []


def test_a_lost_slot_is_rejected_at_write_time(runtime: ContractRuntime) -> None:
    connector = FakeBookingConnector(runtime, facts=booking_facts())
    connector.lose_slot(Slot(**FRIDAY_10))
    rejected = execute(connector, observed_at="2026-03-04T02:18:00.000Z")
    assert rejected["status"] == "rejected"
    assert rejected["error"]["code"] == "slot_unavailable"
    assert connector.read_facts("2026-03-04T02:18:00.000Z").availability[0].available is False


def test_a_fee_change_is_visible_in_the_next_read(runtime: ContractRuntime) -> None:
    connector = FakeBookingConnector(runtime, facts=booking_facts())
    connector.set_fee(Slot(**FRIDAY_10), 2500, price_difference_minor=300)
    facts = connector.read_facts("2026-03-04T02:17:00.000Z")
    assert facts.availability[0].feeMinor == 2500
    assert facts.availability[0].priceDifferenceMinor == 300
