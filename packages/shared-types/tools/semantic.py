"""Cross-field contract rules that JSON Schema alone cannot express.

Each check has a stable `code` that fixtures use in the manifest expectation, so a
fixture that must be rejected says which rule it trips. `test/support/semantic-checks.ts`
implements the same codes for the TypeScript runtime; both run over the same fixtures,
which is what keeps the two runtimes honest.

The rules encode the product requirements: a write needs a live scoped verification,
authority over the resource, a policy decision and confirmation bound to the exact
parameters, an approval when policy demands one, and a case that no operator owns.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable, Iterable, Mapping

from contracts import ContractError, canonical_json, find_forbidden_keys, parameters_digest

Document = Mapping[str, Any]

ESTABLISHED_ASSURANCE = {"challenge_verified", "operator_sso", "service_attested"}
HANDOFF_OWNING_STATUSES = {"accepted", "in_progress"}


@dataclass(frozen=True)
class Check:
    code: str
    schemas: tuple[str, ...]
    run: Callable[[str, Document], list[str]]


@dataclass(frozen=True)
class Violation:
    code: str
    message: str


def _case_of(schema: str, document: Document) -> Document | None:
    if schema == "case":
        return document
    if schema == "case-snapshot":
        return document.get("case")
    return None


def _proposal_of(schema: str, document: Document) -> Document | None:
    if schema == "action-proposal":
        return document
    if schema == "case-snapshot":
        return document.get("proposal")
    return None


def _decision_of(schema: str, document: Document) -> Document | None:
    if schema == "policy-decision":
        return document
    if schema == "case-snapshot":
        return document.get("decision")
    return None


def _approval_of(schema: str, document: Document) -> Document | None:
    if schema == "approval":
        return document
    if schema == "case-snapshot":
        return document.get("approval")
    return None


def _verification_of(schema: str, document: Document) -> Document | None:
    if schema == "verification":
        return document
    if schema == "case-snapshot":
        return document.get("verification")
    return None


def _handoff_of(schema: str, document: Document) -> Document | None:
    if schema == "handoff":
        return document
    if schema == "case-snapshot":
        return document.get("handoff")
    return None


def _operations_of(schema: str, document: Document) -> Iterable[Document]:
    if schema == "operation":
        yield document
    elif schema == "case-snapshot":
        yield from document.get("operations", [])


def _act(schema: str, document: Document) -> str | None:
    proposal = _proposal_of(schema, document)
    if proposal is not None:
        return proposal.get("action")
    decision = _decision_of(schema, document)
    if decision is not None:
        return decision.get("action")
    return None


def _authority_permissions(actor: Document, resource_type: str, resource_id: str) -> set[str]:
    permissions: set[str] = set()
    for grant in actor.get("authorities", []):
        if grant.get("resourceType") == resource_type and grant.get("resourceId") == resource_id:
            permissions.update(grant.get("permissions", []))
    return permissions


# -- checks ---------------------------------------------------------------


def _parameters_canonical(_schema: str, document: Document) -> list[str]:
    proposal = _proposal_of(_schema, document)
    if proposal is None:
        return []
    try:
        canonical_json(proposal.get("parameters"))
    except ContractError as error:
        return [str(error)]
    return []


def _parameter_binding(schema: str, document: Document) -> list[str]:
    proposal = _proposal_of(schema, document)
    if proposal is None:
        return []
    problems: list[str] = []
    try:
        digest = parameters_digest(proposal.get("parameters"))
    except ContractError:
        return ["parameters cannot be encoded for a digest"]
    if digest != proposal.get("parametersDigest"):
        problems.append("parametersDigest does not match the canonical encoding of parameters")
    confirmation = proposal.get("confirmation")
    if confirmation is not None:
        if confirmation.get("parametersDigest") != proposal.get("parametersDigest"):
            problems.append("the confirmation is bound to different parameters than the proposal")
        if confirmation.get("proposalId") != proposal.get("proposalId"):
            problems.append("the confirmation belongs to a different proposal")
    return problems


def _proposal_confirmation_state(schema: str, document: Document) -> list[str]:
    proposal = _proposal_of(schema, document)
    if proposal is None:
        return []
    confirmation = proposal.get("confirmation")
    status = proposal.get("status")
    if status == "confirmed" and confirmation is None:
        problems = ["a confirmed proposal requires its confirmation"]
    else:
        problems = []
    if status in {"proposed", "awaiting_confirmation"} and confirmation is not None:
        problems.append(f"a proposal that is {status} must not carry a confirmation")
    if status in {"superseded", "rejected", "expired"} and confirmation is not None:
        problems.append(f"a proposal that is {status} must not carry a confirmation")
    return problems


def _decision_binding(schema: str, document: Document) -> list[str]:
    if schema != "case-snapshot":
        return []
    proposal = document.get("proposal")
    decision = document.get("decision")
    case = document.get("case")
    if proposal is None or decision is None or case is None:
        return []
    problems: list[str] = []
    if decision.get("proposalId") != proposal.get("proposalId"):
        problems.append("the policy decision was recorded for a different proposal")
    if decision.get("action") != proposal.get("action"):
        problems.append("the policy decision was recorded for a different action")
    if decision.get("parametersDigest") != proposal.get("parametersDigest"):
        problems.append("the policy decision was recorded for different parameters")
    if decision.get("caseId") != case.get("caseId"):
        problems.append("the policy decision belongs to a different case")
    if decision.get("companyId") != case.get("companyId"):
        problems.append("the policy decision belongs to a different company")
    return problems


def _approval_binding(schema: str, document: Document) -> list[str]:
    if schema != "case-snapshot":
        return []
    proposal = document.get("proposal")
    approval = document.get("approval")
    case = document.get("case")
    if proposal is None or approval is None or case is None:
        return []
    problems: list[str] = []
    if approval.get("proposalId") != proposal.get("proposalId"):
        problems.append("the approval was requested for a different proposal")
    if approval.get("parametersDigest") != proposal.get("parametersDigest"):
        problems.append("the approval is bound to different parameters than the proposal")
    decision = document.get("decision")
    if decision is not None and approval.get("decisionId") != decision.get("decisionId"):
        problems.append("the approval refers to a different policy decision")
    if approval.get("caseId") != case.get("caseId"):
        problems.append("the approval belongs to a different case")
    return problems


def _approval_state(schema: str, document: Document) -> list[str]:
    approval = _approval_of(schema, document)
    if approval is None:
        return []
    status = approval.get("status")
    decision = approval.get("decision")
    if status in {"approved", "rejected"} and decision is None:
        return [f"an approval that is {status} requires the operator decision"]
    if status in {"pending", "expired"} and decision is not None:
        return [f"an approval that is {status} must not carry an operator decision"]
    return []


def _approval_authority(schema: str, document: Document) -> list[str]:
    if schema != "case-snapshot":
        return []
    approval = document.get("approval")
    case = document.get("case")
    if approval is None or case is None or approval.get("status") != "approved":
        return []
    decision = approval.get("decision") or {}
    decided_by = decision.get("decidedBy") or {}
    actor_id = decided_by.get("actorId")
    actor = next((item for item in document.get("actors", []) if item.get("actorId") == actor_id), None)
    if actor is None:
        return ["the approving operator is not recorded on the case"]
    problems: list[str] = []
    if actor.get("kind") != "operator":
        problems.append("the approval was given by an actor who is not an operator")
    if actor.get("identityAssurance") not in {"operator_sso", "service_attested"}:
        problems.append("the approving operator is not authenticated")
    permissions = _authority_permissions(actor, "case", case.get("caseId", "")) | _authority_permissions(
        actor, "company", actor.get("companyId", "")
    )
    if "approve" not in permissions:
        problems.append("the approving operator has no approval authority")
    required_role = (approval.get("requirement") or {}).get("approverRole")
    if required_role is not None and decided_by.get("role") != required_role:
        problems.append("the approving operator does not hold the required role")
    return problems


def _policy_outcome_consistency(schema: str, document: Document) -> list[str]:
    decision = _decision_of(schema, document)
    if decision is None:
        return []
    outcome = decision.get("outcome")
    conflicts = decision.get("conflicts") or []
    requirement = decision.get("approvalRequirement")
    problems: list[str] = []
    if outcome == "review":
        if not conflicts:
            problems.append("a review outcome requires at least one recorded conflict")
    elif conflicts:
        problems.append(f"conflicts must not be recorded for the {outcome} outcome")
    if outcome == "require_approval" and requirement is None:
        problems.append("a require_approval outcome requires an approval requirement")
    if outcome in {"allow", "deny", "review"} and requirement is not None:
        problems.append(f"an approval requirement must not be recorded for the {outcome} outcome")
    return problems


_OPERATION_ATTEMPT_OUTCOMES = {
    "confirmed": "succeeded",
    "rejected": "rejected",
    "failed": "failed",
    "unknown": "unknown",
}


def _operation_outcome_consistency(schema: str, document: Document) -> list[str]:
    problems: list[str] = []
    for operation in _operations_of(schema, document):
        status = operation.get("status")
        reference = operation.get("externalReference")
        requires_reconciliation = bool(operation.get("requiresReconciliation"))
        label = operation.get("operationKey", "operation")
        if status == "confirmed":
            if not reference:
                problems.append(f"{label}: a confirmed write requires the backend reference")
            if requires_reconciliation:
                problems.append(f"{label}: a confirmed write does not require reconciliation")
        if status in {"rejected", "failed"}:
            if reference:
                problems.append(f"{label}: a {status} write must not report a backend reference")
            if requires_reconciliation:
                problems.append(f"{label}: a {status} write does not require reconciliation")
        if status == "unknown" and not requires_reconciliation:
            problems.append(f"{label}: an unknown outcome must require reconciliation")
        if operation.get("statusDetail") == "timeout_after_write" and not requires_reconciliation:
            problems.append(f"{label}: a timeout after the write may have applied it, so it must be reconciled")
        expected = _OPERATION_ATTEMPT_OUTCOMES.get(status)
        attempts = operation.get("attempts") or []
        if expected and attempts and attempts[-1].get("outcome") != expected:
            problems.append(f"{label}: the last attempt outcome does not match the operation status {status}")
    case = _case_of(schema, document)
    if case is not None:
        for pending in case.get("pendingActions", []):
            if pending.get("status") == "unknown" and not pending.get("requiresReconciliation"):
                problems.append("case.pendingActions: an unknown outcome must require reconciliation")
            if pending.get("status") in {"confirmed", "rejected", "failed"} and pending.get("requiresReconciliation"):
                problems.append("case.pendingActions: a settled outcome does not require reconciliation")
    return problems


def _idempotent_operation_key(schema: str, document: Document) -> list[str]:
    problems: list[str] = []
    keys: set[str] = set()
    ids: set[str] = set()
    for operation in _operations_of(schema, document):
        key = operation.get("operationKey")
        label = key or "operation"
        if key in keys:
            problems.append(f"{label}: the same operation key is used by more than one operation")
        keys.add(key)
        if operation.get("operationId") in ids:
            problems.append(f"{label}: the same operation id is recorded twice")
        ids.add(operation.get("operationId"))
        attempts = operation.get("attempts") or []
        numbers = [attempt.get("attemptNumber") for attempt in attempts]
        if numbers != list(range(1, len(numbers) + 1)):
            problems.append(f"{label}: attempt numbers must run 1..n in order")
        for attempt in attempts:
            if attempt.get("operationKey") != key:
                problems.append(f"{label}: every attempt must reuse the operation key")
    return problems


def _verification_freshness(schema: str, document: Document) -> list[str]:
    verification = _verification_of(schema, document)
    if verification is None:
        return []
    problems: list[str] = []
    attempts = verification.get("attempts") or {}
    if attempts.get("used", 0) > attempts.get("limit", 0):
        problems.append("verification: more attempts were used than allowed")
    if verification.get("status") == "succeeded":
        completed = verification.get("completedAt")
        if not completed:
            problems.append("verification: a succeeded verification requires completedAt")
        elif completed > verification.get("expiresAt", ""):
            problems.append("verification: completedAt is after expiresAt")
    if schema == "case-snapshot":
        case = document.get("case")
        operations = list(_operations_of(schema, document))
        if case is not None and case.get("verification", {}).get("verificationId") != verification.get("verificationId"):
            problems.append("verification: the case points at a different verification")
        if operations:
            if verification.get("status") != "succeeded":
                problems.append("verification: a write may not be dispatched on a verification that did not succeed")
            for operation in operations:
                if operation.get("requestedAt", "") > verification.get("expiresAt", ""):
                    problems.append("verification: the operation was requested after the verification expired")
                if operation.get("action") not in (verification.get("scope") or {}).get("actions", []):
                    problems.append("verification: the verification does not cover this action")
    return problems


def _handoff_pauses_automation(schema: str, document: Document) -> list[str]:
    handoff = _handoff_of(schema, document)
    if handoff is None:
        return []
    problems: list[str] = []
    status = handoff.get("status")
    if status in HANDOFF_OWNING_STATUSES and not handoff.get("automationPaused"):
        problems.append("handoff: an owned handoff must pause automated writes")
    if schema == "case-snapshot" and status in HANDOFF_OWNING_STATUSES:
        case = document.get("case") or {}
        owner = case.get("owner") or {}
        if owner.get("kind") != "operator":
            problems.append("handoff: the operator handoff requires the case to be operator owned")
        if not owner.get("automationPaused"):
            problems.append("handoff: the case must report automation as paused")
    return problems


def _case_channel_continuity(schema: str, document: Document) -> list[str]:
    case = _case_of(schema, document)
    if case is None:
        return []
    problems: list[str] = []
    participants = case.get("participants", [])
    for participant in participants:
        if participant.get("role") == "customer" and participant.get("actorId") is not None:
            has_verification = participant.get("verificationId") is not None
            has_timestamp = participant.get("verifiedAt") is not None
            if has_verification != has_timestamp:
                problems.append("case: a customer participant needs both verificationId and verifiedAt")
    verified_channels = {
        (item.get("channelAddress", {}).get("channel"), item.get("channelAddress", {}).get("address")): item.get(
            "verificationId"
        )
        for item in participants
        if item.get("verificationId") is not None
    }
    for linked in case.get("linkedChannels", []):
        address = linked.get("channelAddress", {})
        key = (address.get("channel"), address.get("address"))
        if key not in verified_channels:
            problems.append("case: a channel may only be linked through a verified participant")
        elif verified_channels[key] != linked.get("verificationId"):
            problems.append("case: the linked channel cites a different verification")
    return problems


def _forbidden_verification_secrets(_schema: str, document: Document) -> list[str]:
    return [f"verification secrets must not be recorded at {path}" for path in find_forbidden_keys(document)]


def _actor_authority_scope(schema: str, document: Document) -> list[str]:
    if schema != "case-snapshot":
        return []
    proposal = document.get("proposal")
    verification = document.get("verification")
    case = document.get("case")
    if proposal is None or case is None:
        return []
    confirmation = proposal.get("confirmation")
    if confirmation is None:
        return []
    confirmed_by = confirmation.get("confirmedBy") or {}
    actor = next((item for item in document.get("actors", []) if item.get("actorId") == confirmed_by.get("actorId")), None)
    if actor is None:
        return ["authority: the confirming actor is not recorded on the case"]
    problems: list[str] = []
    if actor.get("kind") != confirmed_by.get("kind"):
        problems.append("authority: the confirming actor kind does not match the actor record")
    if actor.get("identityAssurance") not in ESTABLISHED_ASSURANCE:
        problems.append("authority: the confirming actor identity is not established")
    if verification is not None:
        scope = verification.get("scope") or {}
        permissions = _authority_permissions(actor, scope.get("resourceType", ""), scope.get("resourceId", ""))
        if "write" not in permissions:
            case_permissions = _authority_permissions(actor, "case", case.get("caseId", ""))
            if "write" not in case_permissions:
                problems.append("authority: the confirming actor may not write to the verified resource")
    return problems


def _connector_request_shape(_schema: str, document: Document) -> list[str]:
    operation = document.get("operation")
    problems: list[str] = []
    if operation in {"execute", "lookup"} and document.get("operationKey") is None:
        problems.append("connector-request: execute and lookup require the operation key")
    if operation == "execute":
        for field in ("operationId", "action", "parametersDigest"):
            if document.get(field) is None:
                problems.append(f"connector-request: execute requires {field}")
    if operation == "lookup" and document.get("operationId") is None:
        problems.append("connector-request: lookup requires the operation id")
    if operation == "read" and document.get("parametersDigest") is not None:
        problems.append("connector-request: a read carries no parameter digest")
    return problems


def _connector_response_consistency(_schema: str, document: Document) -> list[str]:
    status = document.get("status")
    operation = document.get("operation")
    error = document.get("error")
    lookup = document.get("lookup")
    problems: list[str] = []
    if status == "ok" and error is not None:
        problems.append("connector-response: a successful call must not carry an error")
    if status in {"rejected", "failed", "unknown"} and error is None:
        problems.append(f"connector-response: a {status} call must explain the error")
    if status == "unknown" and error is not None and error.get("retryable"):
        problems.append("connector-response: an unknown outcome is resolved by lookup, never by a retry")
    if status == "ok" and operation == "execute" and not document.get("externalReference"):
        problems.append("connector-response: a successful write must report the backend reference")
    if status == "ok" and operation == "lookup" and lookup is None:
        problems.append("connector-response: a lookup call must report the lookup result")
    if lookup is not None:
        if lookup.get("found") and lookup.get("status") == "confirmed" and not lookup.get("externalReference"):
            problems.append("connector-response: a confirmed lookup must report the backend reference")
        if not lookup.get("found") and lookup.get("externalReference"):
            problems.append("connector-response: an operation that was not found has no reference")
    return problems


def _unique_channel_delivery(_schema: str, document: Document) -> list[str]:
    seen: set[tuple[str, str, str]] = set()
    problems: list[str] = []
    for message in document.get("messages", []):
        delivery = message.get("delivery") or {}
        key = (delivery.get("channel"), (message.get("from") or {}).get("address"), delivery.get("deliveryId"))
        if key in seen:
            problems.append(f"batch: duplicate delivery {key[2]} on {key[0]}")
        seen.add(key)
    return problems


def _case_owner_exclusive(schema: str, document: Document) -> list[str]:
    case = _case_of(schema, document)
    if case is None:
        return []
    owner = case.get("owner") or {}
    problems: list[str] = []
    if owner.get("kind") == "operator":
        if owner.get("ownerId") is None:
            problems.append("case: an operator owner requires the operator id")
        if owner.get("claimedAt") is None:
            problems.append("case: an operator owner requires the claim time")
        if not owner.get("automationPaused"):
            problems.append("case: automation must be paused while an operator owns the case")
    if owner.get("kind") == "automation" and owner.get("ownerId") is not None:
        problems.append("case: an automated case has no operator owner")
    return problems


CHECKS: tuple[Check, ...] = (
    Check("parameters_canonical_json", ("action-proposal", "case-snapshot"), _parameters_canonical),
    Check("parameter_binding", ("action-proposal", "case-snapshot"), _parameter_binding),
    Check("proposal_confirmation_state", ("action-proposal", "case-snapshot"), _proposal_confirmation_state),
    Check("decision_binding", ("case-snapshot",), _decision_binding),
    Check("approval_binding", ("case-snapshot",), _approval_binding),
    Check("approval_state", ("approval", "case-snapshot"), _approval_state),
    Check("approval_authority", ("case-snapshot",), _approval_authority),
    Check("policy_outcome_consistency", ("policy-decision", "case-snapshot"), _policy_outcome_consistency),
    Check("operation_outcome_consistency", ("operation", "case-snapshot"), _operation_outcome_consistency),
    Check("idempotent_operation_key", ("operation", "case-snapshot"), _idempotent_operation_key),
    Check("verification_freshness", ("verification", "case-snapshot"), _verification_freshness),
    Check("handoff_pauses_automation", ("handoff", "case-snapshot"), _handoff_pauses_automation),
    Check("case_channel_continuity", ("case", "case-snapshot"), _case_channel_continuity),
    Check("case_owner_exclusive", ("case", "case-snapshot"), _case_owner_exclusive),
    Check("forbidden_verification_secrets", (), _forbidden_verification_secrets),
    Check("actor_authority_scope", ("case-snapshot",), _actor_authority_scope),
    Check("connector_request_shape", ("connector-request",), _connector_request_shape),
    Check("connector_response_consistency", ("connector-response",), _connector_response_consistency),
    Check("unique_channel_delivery", ("inbound-message-batch",), _unique_channel_delivery),
)


def run_checks(schema: str, document: Document) -> list[Violation]:
    """Apply every check that applies to `schema` and return the violations found."""
    violations: list[Violation] = []
    for check in CHECKS:
        if check.schemas and schema not in check.schemas:
            continue
        for message in check.run(schema, document):
            violations.append(Violation(check.code, message))
    return violations
