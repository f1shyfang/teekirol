"""Verified results the orchestrator reports back to the concierge.

A result is evidence: an operation record from execution, a connector response, a policy
decision or a fresh booking read. The service maps each one onto the same outcome union
and picks the strongest outcome to describe, so a timeout is never described as a
rejection and a success without a reference is never described as a change.

`connector_response` results must carry the operation id the orchestrator claimed, because
the shared outbound contract binds a customer-facing confirmation to that operation.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from pydantic import ValidationError

from .contracts import ContractRuntime
from .models import LiveBookingFacts

OUTCOME_PRIORITY = {
    "confirmed": 6,
    "unknown": 5,
    "pending": 4,
    "rejected": 3,
    "failed": 2,
    "policy": 1,
    "read": 0,
}


class ResultError(ValueError):
    """A submitted result cannot be interpreted as verified evidence."""

    def __init__(self, code: str, detail: str) -> None:
        self.code = code
        self.detail = detail
        super().__init__(f"{code}: {detail}")


@dataclass(frozen=True)
class VerifiedOutcome:
    kind: str
    status: str
    document: Mapping[str, Any]
    operation_id: str | None = None
    reference: str | None = None
    observed_at: str | None = None
    facts: LiveBookingFacts | None = None
    approval: Mapping[str, Any] | None = None
    case_id: str | None = None

    @property
    def priority(self) -> int:
        return OUTCOME_PRIORITY.get(self.status, 0)


def normalize(runtime: ContractRuntime, submission: Any, observed_at: str) -> list[VerifiedOutcome]:
    outcomes: list[VerifiedOutcome] = []
    for entry in submission.results:
        if not isinstance(entry, Mapping):
            raise ResultError("malformed_result", "each result must be an object")
        kind = entry.get("kind")
        if kind == "operation":
            outcomes.append(_operation(runtime, entry, observed_at))
        elif kind == "connector_response":
            outcomes.append(_connector_response(runtime, entry, observed_at))
        elif kind == "booking_read":
            outcomes.append(_booking_read(entry))
        elif kind == "policy_decision":
            outcomes.append(_policy_decision(runtime, entry, observed_at))
        else:
            raise ResultError("unsupported_result_kind", f"result kind {kind!r} is not supported")
    return outcomes


def primary(outcomes: list[VerifiedOutcome]) -> VerifiedOutcome:
    return max(outcomes, key=lambda outcome: (outcome.priority, outcome.observed_at or ""))


def _operation(runtime: ContractRuntime, entry: Mapping[str, Any], observed_at: str) -> VerifiedOutcome:
    document = entry.get("operation")
    if not isinstance(document, Mapping):
        raise ResultError("malformed_result", "an operation result must carry an 'operation' document")
    runtime.require("operation", document)
    status = str(document.get("status"))
    if status == "confirmed" and not document.get("externalReference"):
        # The shared contracts already reject this; keep the guard explicit.
        raise ResultError("missing_reference", "a confirmed operation must carry the backend reference")
    normalized = status if status in OUTCOME_PRIORITY else "pending"
    return VerifiedOutcome(
        kind="operation",
        status=normalized,
        document=document,
        operation_id=str(document.get("operationId")),
        reference=str(document["externalReference"]) if document.get("externalReference") else None,
        observed_at=str(observed_at),
    )


def _connector_response(
    runtime: ContractRuntime, entry: Mapping[str, Any], observed_at: str
) -> VerifiedOutcome:
    document = entry.get("response")
    if not isinstance(document, Mapping):
        raise ResultError("malformed_result", "a connector response result must carry a 'response' document")
    runtime.require("connector-response", document)
    operation_id = entry.get("operationId")
    if not isinstance(operation_id, str) or not operation_id:
        raise ResultError(
            "missing_operation_id",
            "a connector response must carry the operationId the orchestrator claimed, so a reply can cite it",
        )
    case_id = entry.get("caseId")
    if not isinstance(case_id, str) or not case_id:
        raise ResultError(
            "missing_case_id",
            "a connector response must carry the caseId it was made for, so it cannot answer for another case",
        )
    status = document.get("status")
    reference = document.get("externalReference")
    if document.get("operation") == "lookup":
        return _lookup(operation_id=operation_id, case_id=case_id, document=document, observed_at=observed_at)
    if document.get("operation") == "execute" and status == "ok" and not reference:
        # Mirrors `executionResultFromResponse`: success without a reference is unknown.
        return VerifiedOutcome(
            kind="connector_response",
            status="unknown",
            document=document,
            operation_id=operation_id,
            observed_at=str(observed_at),
            case_id=case_id,
        )
    mapped = {"ok": "confirmed", "rejected": "rejected", "failed": "failed", "unknown": "unknown"}.get(
        str(status), "unknown"
    )
    if document.get("operation") != "execute":
        raise ResultError(
            "unsupported_result_kind",
            "only an execute or lookup connector response can settle a booking change; "
            "use a booking_read for reads",
        )
    return VerifiedOutcome(
        kind="connector_response",
        status=mapped,
        document=document,
        operation_id=operation_id,
        reference=str(reference) if reference else None,
        observed_at=str(observed_at),
        case_id=case_id,
    )


_LOOKUP_STATUS = {
    "confirmed": "confirmed",
    "rejected": "rejected",
    "failed": "failed",
    "unknown": "unknown",
    "pending": "pending",
    "in_flight": "pending",
}


def _lookup(
    *, operation_id: str, case_id: str, document: Mapping[str, Any], observed_at: str
) -> VerifiedOutcome:
    """A lookup settles an operation key; not found means nothing was written."""
    lookup = document.get("lookup") or {}
    if not lookup.get("found"):
        return VerifiedOutcome(
            kind="connector_response",
            status="failed",
            document=document,
            operation_id=operation_id,
            observed_at=str(observed_at),
            case_id=case_id,
        )
    status = _LOOKUP_STATUS.get(str(lookup.get("status")), "unknown")
    reference = lookup.get("externalReference")
    if status == "confirmed" and not reference:
        # Mirrors `reconcileOperation`: a confirmed lookup must name the write.
        raise ResultError("missing_reference", "a confirmed lookup must carry the backend reference")
    return VerifiedOutcome(
        kind="connector_response",
        status=status,
        document=document,
        operation_id=operation_id,
        reference=str(reference) if reference else None,
        observed_at=str(observed_at),
        case_id=case_id,
    )


def _booking_read(entry: Mapping[str, Any]) -> VerifiedOutcome:
    raw = entry.get("facts")
    if not isinstance(raw, Mapping):
        raise ResultError("malformed_result", "a booking read must carry 'facts'")
    try:
        facts = LiveBookingFacts.model_validate(raw)
    except ValidationError as error:
        raise ResultError("malformed_result", f"booking facts are invalid: {error.errors()[0]['msg']}") from error
    return VerifiedOutcome(
        kind="booking_read",
        status="read",
        document=dict(raw),
        observed_at=facts.readAt,
        facts=facts,
    )


def _policy_decision(
    runtime: ContractRuntime, entry: Mapping[str, Any], observed_at: str
) -> VerifiedOutcome:
    decision = entry.get("decision")
    if not isinstance(decision, Mapping):
        raise ResultError("malformed_result", "a policy result must carry a 'decision' document")
    runtime.require("policy-decision", decision)
    approval = entry.get("approval")
    if approval is not None:
        if not isinstance(approval, Mapping):
            raise ResultError("malformed_result", "an approval must be a document")
        runtime.require("approval", approval)
    operation_id = entry.get("operationId")
    return VerifiedOutcome(
        kind="policy_decision",
        status="policy",
        document=decision,
        operation_id=str(operation_id) if isinstance(operation_id, str) else None,
        observed_at=str(observed_at),
        approval=approval,
    )
