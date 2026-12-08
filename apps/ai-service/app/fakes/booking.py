"""A deterministic booking backend for local integration and tests.

The fake speaks the shared connector contract: `read` returns a scoped booking read,
`execute` an `operationKey`-idempotent write, and `lookup` the status of a key it may have
applied. It is the only place in the AI service that models a backend, and it is not wired
into a production path: execution (assignment E) owns real dispatch, and assignment G owns
the real booking integration.

Everything it returns is validated against `packages/shared-types/schemas/v1`, and it is
scriptable so the replay tests can inject exactly the situations the product has to handle:

    connector = FakeBookingConnector(runtime)
    connector.lose_slot(slot)                 # the slot disappears after the quote
    connector.set_fee(slot, 2500)             # the price changes before confirmation
    connector.timeout_next_write(operation_key)   # a timeout after the write may have applied
    connector.reject_next_write(operation_key)    # a definitive refusal
"""

from __future__ import annotations

import copy
import uuid
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

from ..contracts import ContractRuntime
from ..models import LiveBookingFacts, Slot


@dataclass
class FakeWrite:
    operation_key: str
    status: str
    reference: str | None = None
    detail: str = "dispatched"


@dataclass
class FakeBookingConnector:
    runtime: ContractRuntime
    facts: Mapping[str, Any]
    connector_id: str = "booking-fake"
    guarantees: Mapping[str, bool] = field(
        default_factory=lambda: {"idempotentWrite": True, "lookupSupported": True}
    )
    _writes: dict[str, FakeWrite] = field(default_factory=dict)
    _timeouts: set[str] = field(default_factory=set)
    _rejections: set[str] = field(default_factory=set)
    _counter: int = 0

    # -- scripting ---------------------------------------------------------

    def set_fee(self, slot: Slot, fee_minor: int, price_difference_minor: int = 0) -> None:
        self._availability_entry(slot)["feeMinor"] = fee_minor
        self._availability_entry(slot)["priceDifferenceMinor"] = price_difference_minor

    def lose_slot(self, slot: Slot) -> None:
        for entry in self.facts["availability"]:
            if entry["slot"] == {"date": slot.date, "startTime": slot.startTime}:
                entry["available"] = False

    def add_slot(self, slot: Slot, fee_minor: int, currency: str = "AUD") -> None:
        self.facts["availability"].append(
            {
                "slot": {"date": slot.date, "startTime": slot.startTime},
                "feeMinor": fee_minor,
                "priceDifferenceMinor": 0,
                "currency": currency,
                "available": True,
                "availabilityId": f"avail-{slot.date}-{slot.startTime}",
            }
        )

    def timeout_next_write(self, operation_key: str) -> None:
        self._timeouts.add(operation_key)

    def reject_next_write(self, operation_key: str) -> None:
        self._rejections.add(operation_key)

    def read_facts(self, read_at: str) -> LiveBookingFacts:
        document = copy.deepcopy(dict(self.facts))
        document["readAt"] = read_at
        return LiveBookingFacts.model_validate(document)

    # -- connector contract ------------------------------------------------

    def read(self, *, invocation_id: str, case_id: str, company_id: str, observed_at: str) -> dict[str, Any]:
        response = {
            "contractVersion": self.runtime.contract_version,
            "invocationId": invocation_id,
            "connectorId": self.connector_id,
            "operation": "read",
            "observedAt": observed_at,
            "status": "ok",
            "data": {"facts": copy.deepcopy(dict(self.facts))},
        }
        return self.runtime.require("connector-response", response)

    def execute(
        self,
        *,
        invocation_id: str,
        case_id: str,
        company_id: str,
        operation_id: str,
        operation_key: str,
        parameters: Mapping[str, Any],
        observed_at: str,
    ) -> dict[str, Any]:
        existing = self._writes.get(operation_key)
        if existing is not None:
            # Idempotent on the operation key: a repeat returns the first outcome, so a
            # concurrent confirmation on another channel cannot change the booking twice.
            return self._response_for(existing, invocation_id, observed_at)

        if operation_key in self._rejections:
            self._rejections.discard(operation_key)
            write = FakeWrite(operation_key, "rejected", None, "validation_failed")
            self._writes[operation_key] = write
            return self._response_for(write, invocation_id, observed_at)

        if operation_key in self._timeouts:
            self._timeouts.discard(operation_key)
            write = FakeWrite(operation_key, "unknown", None, "timeout_after_write")
            self._writes[operation_key] = write
            return self._response_for(write, invocation_id, observed_at)

        to_slot = parameters.get("toSlot") or {}
        if not self._slot_is_available(to_slot):
            write = FakeWrite(operation_key, "rejected", None, "slot_unavailable")
            self._writes[operation_key] = write
            return self._response_for(write, invocation_id, observed_at)

        self._counter += 1
        write = FakeWrite(operation_key, "confirmed", f"BK-{90000 + self._counter}", "dispatched")
        self._writes[operation_key] = write
        return self._response_for(write, invocation_id, observed_at)

    def lookup(self, *, invocation_id: str, operation_key: str, observed_at: str) -> dict[str, Any]:
        write = self._writes.get(operation_key)
        if write is None:
            response = {
                "contractVersion": self.runtime.contract_version,
                "invocationId": invocation_id,
                "connectorId": self.connector_id,
                "operation": "lookup",
                "observedAt": observed_at,
                "status": "ok",
                "lookup": {"found": False, "operationKey": operation_key, "status": "failed"},
            }
            return self.runtime.require("connector-response", response)

        if write.status == "unknown":
            # A timeout after the write: looking the key up settles it once.
            write.status = "confirmed"
            write.reference = write.reference or f"BK-{90000 + 1}"
            write.detail = "reconciled"
        response = {
            "contractVersion": self.runtime.contract_version,
            "invocationId": invocation_id,
            "connectorId": self.connector_id,
            "operation": "lookup",
            "observedAt": observed_at,
            "status": "ok",
            "lookup": {
                "found": True,
                "operationKey": operation_key,
                "status": write.status,
                **({"externalReference": write.reference} if write.reference else {}),
            },
        }
        return self.runtime.require("connector-response", response)

    # -- internals ---------------------------------------------------------

    def _response_for(self, write: FakeWrite, invocation_id: str, observed_at: str) -> dict[str, Any]:
        base: dict[str, Any] = {
            "contractVersion": self.runtime.contract_version,
            "invocationId": invocation_id,
            "connectorId": self.connector_id,
            "operation": "execute",
            "observedAt": observed_at,
        }
        if write.status == "confirmed" and write.reference:
            base["status"] = "ok"
            base["externalReference"] = write.reference
            base["data"] = {"statusDetail": write.detail}
        elif write.status == "rejected":
            base["status"] = "rejected"
            base["error"] = {
                "code": write.detail,
                "detail": "The booking system refused the change.",
                "retryable": False,
            }
        elif write.status == "unknown":
            base["status"] = "unknown"
            base["error"] = {
                "code": "gateway_timeout",
                "detail": "The booking system did not answer before the deadline.",
                "retryable": False,
            }
        else:
            base["status"] = "failed"
            base["error"] = {"code": write.detail, "detail": "The write failed.", "retryable": True}
        return self.runtime.require("connector-response", base)

    def _slot_is_available(self, to_slot: Mapping[str, Any]) -> bool:
        wanted = {"date": to_slot.get("date"), "startTime": to_slot.get("startTime")}
        for entry in self.facts["availability"]:
            if entry["slot"] == wanted:
                return bool(entry.get("available", True))
        return False

    def _availability_entry(self, slot: Slot) -> dict[str, Any]:
        wanted = {"date": slot.date, "startTime": slot.startTime}
        for entry in self.facts["availability"]:
            if entry["slot"] == wanted:
                return entry
        raise KeyError(f"slot {slot.date} {slot.startTime} is not in the fake availability")


def new_invocation_id() -> str:
    return str(uuid.uuid4())
