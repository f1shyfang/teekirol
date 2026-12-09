"""The identity, authority and freshness rules the concierge applies before it acts.

These are the Python counterparts of the small predicates in
`packages/shared-types/src`: `hasAuthority`, `hasAuthorityForCase`,
`isIdentityEstablished`, `verificationAuthorizes` and `handoffOwnsCase`. They are
predicates over contract documents, not a copy of the schemas: every document still comes
from the shared schemas, and `tests/test_authority.py` pins these functions against the
shared fixtures so a change in `packages/shared-types` cannot silently diverge here.
Confirmation binding is checked by digest in `app/proposals.py`.

The AI service never decides that a write is allowed. It uses these rules to decide
whether it may interpret a request at all and whether it may propose or ask for a
confirmation. The authoritative pre-dispatch checklist stays with execution
(`evaluateDispatchGuard`).
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

ESTABLISHED_ASSURANCE = frozenset({"challenge_verified", "operator_sso", "service_attested"})
HANDOFF_OWNING_STATUSES = frozenset({"accepted", "in_progress"})

Actor = Mapping[str, Any]
Verification = Mapping[str, Any]
Proposal = Mapping[str, Any]
Handoff = Mapping[str, Any]


def has_authority(actor: Actor, resource_type: str, resource_id: str, permission: str) -> bool:
    for grant in actor.get("authorities", []):
        if (
            grant.get("resourceType") == resource_type
            and grant.get("resourceId") == resource_id
            and permission in grant.get("permissions", [])
        ):
            return True
    return False


def has_authority_for_case(
    actor: Actor,
    resource_type: str,
    resource_id: str,
    case_id: str,
    permission: str,
) -> bool:
    return has_authority(actor, resource_type, resource_id, permission) or has_authority(
        actor, "case", case_id, permission
    )


def is_identity_established(actor: Actor) -> bool:
    return actor.get("identityAssurance") in ESTABLISHED_ASSURANCE


def verification_authorizes(verification: Verification, at: str, action: str) -> bool:
    """True when the verification allows `action` on the verified resource at `at`."""
    if verification.get("status") != "succeeded":
        return False
    attempts = verification.get("attempts") or {}
    if int(attempts.get("used", 0)) > int(attempts.get("limit", 0)):
        return False
    if at > str(verification.get("expiresAt", "")):
        return False
    return action in (verification.get("scope") or {}).get("actions", [])


def verification_covers(verification: Verification, resource_type: str, resource_id: str) -> bool:
    scope = verification.get("scope") or {}
    return scope.get("resourceType") == resource_type and scope.get("resourceId") == resource_id


def handoff_owns_case(handoff: Handoff | None) -> bool:
    return handoff is not None and handoff.get("status") in HANDOFF_OWNING_STATUSES


def case_is_automation_paused(case: Mapping[str, Any], handoff: Handoff | None = None) -> bool:
    owner = case.get("owner") or {}
    return bool(owner.get("kind") == "operator" or owner.get("automationPaused") or handoff_owns_case(handoff))
