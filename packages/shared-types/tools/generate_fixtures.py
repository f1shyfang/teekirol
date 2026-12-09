"""Generates the shared fixtures in `fixtures/v1`.

The fixtures are the cross-runtime evidence for assignment A: the same JSON documents
are validated by the TypeScript tests and by `tools/verify_fixtures.py`. Generating them
keeps parameter digests correct and keeps the intent of each invalid case documented in
the manifest.

Run with `npm run fixtures:generate` (or `python3 tools/generate_fixtures.py`).
"""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

from contracts import FIXTURE_DIRECTORY, parameters_digest, write_fixture

VERSION = "1.0"

COMPANY = "4f3d2c1b-0a99-4b88-8776-655443322110"
CASE = "6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928"
BOOKING = "1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4051"
SERVICE = "2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d"
PAYMENT = "99999999-0000-4000-8000-000000000001"
CARD = "88888888-0000-4000-8000-000000000001"

CUSTOMER = "aaaaaaaa-0000-4000-8000-000000000001"
OPERATOR = "aaaaaaaa-0000-4000-8000-000000000002"
APPROVER = "aaaaaaaa-0000-4000-8000-000000000003"

VERIFICATION = "bbbbbbbb-0000-4000-8000-000000000001"
UNKNOWN_VERIFICATION = "bbbbbbbb-0000-4000-8000-000000000002"

BOOKING_PROPOSAL = "cccccccc-0000-4000-8000-000000000001"
BOOKING_CONFIRMATION = "cccccccc-0000-4000-8000-000000000002"
REFUND_PROPOSAL = "cccccccc-0000-4000-8000-000000000011"
REFUND_CONFIRMATION = "cccccccc-0000-4000-8000-000000000012"
REFUND_APPROVAL = "eeeeeeee-0000-4000-8000-000000000001"

DECISION_ALLOW = "dddddddd-0000-4000-8000-000000000001"
DECISION_REFUND = "dddddddd-0000-4000-8000-000000000002"
DECISION_REVIEW = "dddddddd-0000-4000-8000-000000000003"

BOOKING_OPERATION = "ffffffff-0000-4000-8000-000000000001"
BOOKING_OPERATION_SECOND = "ffffffff-0000-4000-8000-000000000002"
REFUND_OPERATION = "ffffffff-0000-4000-8000-000000000011"
BOOKING_KEY = "booking.change-6b6a5f4e-20260306-1"
REFUND_KEY = "refund.issue-99999999-20260304-1"

HANDOFF = "11111111-0000-4000-8000-000000000001"

VOICE_ADDRESS = "+61412345678"
CHAT_ADDRESS = "chat-session-8f21a0"
INBOX_ADDRESS = "front-desk@example.com"

T0 = "2026-03-04T02:15:00.000Z"
T1 = "2026-03-04T02:16:00.000Z"
T2 = "2026-03-04T02:17:00.000Z"
T3 = "2026-03-04T02:18:00.000Z"
T4 = "2026-03-04T02:19:00.000Z"
T5 = "2026-03-04T02:20:00.000Z"
T6 = "2026-03-04T02:21:00.000Z"
EXPIRY = "2026-03-04T03:15:00.000Z"
BEFORE_EXPIRY = "2026-03-04T02:10:00.000Z"

POLICY_VERSION = "3.2.0"
REFUND_POLICY_VERSION = "5.0.1"
REFERENCE = "BK-88213"

FIXTURES: list[dict[str, Any]] = []


def add(relative_path: str, schema: str, document: Any, note: str, invalid_code: str | None = None) -> None:
    expectation = {"valid": True} if invalid_code is None else {"valid": False, "code": invalid_code}
    FIXTURES.append(
        {
            "id": relative_path.replace(".json", ""),
            "schema": schema,
            "path": relative_path,
            "expect": expectation,
            "note": note,
            "document": document,
        }
    )


# -- parameter sets -------------------------------------------------------

BOOKING_PARAMETERS = {
    "bookingId": BOOKING,
    "serviceId": SERVICE,
    "fromSlot": {"date": "2026-03-05", "startTime": "09:00"},
    "toSlot": {"date": "2026-03-06", "startTime": "10:00"},
    "feeMinor": 1500,
    "currency": "AUD",
}

REFUND_PARAMETERS = {
    "paymentId": PAYMENT,
    "amountMinor": 48000,
    "currency": "AUD",
    "destination": {"kind": "original_payment_method", "maskedInstrument": "visa-4242"},
    "reason": "service_not_delivered",
}

BOOKING_DIGEST = parameters_digest(BOOKING_PARAMETERS)
REFUND_DIGEST = parameters_digest(REFUND_PARAMETERS)


def patched(document: Any, **overrides: Any) -> Any:
    """Deep copy with dotted-path overrides, e.g. `patched(doc, **{"case.status": "open"})`."""
    clone = copy.deepcopy(document)
    for dotted, value in overrides.items():
        cursor = clone
        keys = dotted.split(".")
        for key in keys[:-1]:
            cursor = cursor[int(key)] if isinstance(cursor, list) else cursor[key]
        last = keys[-1]
        if isinstance(cursor, list):
            cursor[int(last)] = value
        else:
            cursor[last] = value
    return clone


def without(document: Any, *dotted_paths: str) -> Any:
    clone = copy.deepcopy(document)
    for dotted in dotted_paths:
        cursor = clone
        keys = dotted.split(".")
        for key in keys[:-1]:
            cursor = cursor[key]
        cursor.pop(keys[-1], None)
    return clone


# -- records --------------------------------------------------------------

customer_actor = {
    "contractVersion": VERSION,
    "actorId": CUSTOMER,
    "companyId": COMPANY,
    "kind": "customer",
    "displayName": "Sam Rivera",
    "authenticatedAt": T0,
    "identityAssurance": "challenge_verified",
    "verificationId": VERIFICATION,
    "authorities": [
        {"resourceType": "booking", "resourceId": BOOKING, "permissions": ["read", "write"]},
        {"resourceType": "payment", "resourceId": PAYMENT, "permissions": ["read", "write"]},
    ],
}

operator_actor = {
    "contractVersion": VERSION,
    "actorId": OPERATOR,
    "companyId": COMPANY,
    "kind": "operator",
    "displayName": "Priya Nair",
    "authenticatedAt": T0,
    "identityAssurance": "operator_sso",
    "authorities": [{"resourceType": "case", "resourceId": CASE, "permissions": ["read", "write", "approve"]}],
}

approver_actor = {
    "contractVersion": VERSION,
    "actorId": APPROVER,
    "companyId": COMPANY,
    "kind": "operator",
    "displayName": "Daniel Okafor",
    "authenticatedAt": T0,
    "identityAssurance": "operator_sso",
    "authorities": [{"resourceType": "case", "resourceId": CASE, "permissions": ["read", "write", "approve"]}],
}

booking_verification = {
    "contractVersion": VERSION,
    "verificationId": VERIFICATION,
    "companyId": COMPANY,
    "caseId": CASE,
    "subjectActorId": CUSTOMER,
    "workflow": "update_booking",
    "scope": {"resourceType": "booking", "resourceId": BOOKING, "actions": ["booking.update"]},
    "level": "challenge",
    "status": "succeeded",
    "attempts": {"used": 1, "limit": 3},
    "startedAt": T0,
    "expiresAt": EXPIRY,
    "completedAt": "2026-03-04T02:15:40.000Z",
    "secretsRecorded": False,
}

refund_verification = {
    "contractVersion": VERSION,
    "verificationId": UNKNOWN_VERIFICATION,
    "companyId": COMPANY,
    "caseId": CASE,
    "subjectActorId": CUSTOMER,
    "workflow": "issue_refund",
    "scope": {"resourceType": "payment", "resourceId": PAYMENT, "actions": ["refund.issue"]},
    "level": "challenge",
    "status": "succeeded",
    "attempts": {"used": 2, "limit": 3},
    "startedAt": T0,
    "expiresAt": EXPIRY,
    "completedAt": "2026-03-04T02:15:40.000Z",
    "secretsRecorded": False,
}

booking_confirmation = {
    "contractVersion": VERSION,
    "confirmationId": BOOKING_CONFIRMATION,
    "proposalId": BOOKING_PROPOSAL,
    "parametersDigest": BOOKING_DIGEST,
    "confirmedBy": {"actorId": CUSTOMER, "kind": "customer"},
    "confirmedAt": T2,
    "channel": "voice",
    "materialEffects": [
        "A change fee of AUD 15.00 applies.",
        "The existing slot on Thursday 5 March at 09:00 is released.",
    ],
}

booking_proposal = {
    "contractVersion": VERSION,
    "proposalId": BOOKING_PROPOSAL,
    "caseId": CASE,
    "companyId": COMPANY,
    "workflow": "update_booking",
    "action": "booking.update",
    "proposedBy": {"kind": "ai"},
    "proposedAt": T1,
    "parameters": BOOKING_PARAMETERS,
    "parametersDigest": BOOKING_DIGEST,
    "status": "confirmed",
    "confirmation": booking_confirmation,
}

booking_decision = {
    "contractVersion": VERSION,
    "decisionId": DECISION_ALLOW,
    "companyId": COMPANY,
    "caseId": CASE,
    "proposalId": BOOKING_PROPOSAL,
    "action": "booking.update",
    "evaluatedAt": T3,
    "policy": {"policyId": "booking-changes", "version": POLICY_VERSION, "effectiveFrom": "2026-01-01T00:00:00.000Z"},
    "outcome": "allow",
    "reason": {
        "code": "policy_allowed",
        "detail": "One move per booking with a 15.00 AUD fee is allowed up to 24 hours before the slot.",
    },
    "parametersDigest": BOOKING_DIGEST,
}

booking_operation = {
    "contractVersion": VERSION,
    "operationId": BOOKING_OPERATION,
    "operationKey": BOOKING_KEY,
    "companyId": COMPANY,
    "caseId": CASE,
    "proposalId": BOOKING_PROPOSAL,
    "action": "booking.update",
    "parametersDigest": BOOKING_DIGEST,
    "requestedAt": T4,
    "status": "confirmed",
    "statusDetail": "reconciled",
    "attempts": [
        {"attemptNumber": 1, "operationKey": BOOKING_KEY, "startedAt": T4, "finishedAt": T5, "outcome": "succeeded"}
    ],
    "externalReference": REFERENCE,
    "requiresReconciliation": False,
    "connector": {"connectorId": "booking-sandbox", "idempotentWrite": True, "lookupSupported": True},
    "lastReconciledAt": T5,
}

refund_confirmation = {
    "contractVersion": VERSION,
    "confirmationId": REFUND_CONFIRMATION,
    "proposalId": REFUND_PROPOSAL,
    "parametersDigest": REFUND_DIGEST,
    "confirmedBy": {"actorId": CUSTOMER, "kind": "customer"},
    "confirmedAt": T2,
    "channel": "voice",
    "materialEffects": [
        "AUD 480.00 is returned to the card ending 4242.",
        "The refund settles in up to three business days.",
    ],
}

refund_proposal = {
    "contractVersion": VERSION,
    "proposalId": REFUND_PROPOSAL,
    "caseId": CASE,
    "companyId": COMPANY,
    "workflow": "issue_refund",
    "action": "refund.issue",
    "proposedBy": {"kind": "ai"},
    "proposedAt": T1,
    "parameters": REFUND_PARAMETERS,
    "parametersDigest": REFUND_DIGEST,
    "status": "confirmed",
    "confirmation": refund_confirmation,
}

refund_decision = {
    "contractVersion": VERSION,
    "decisionId": DECISION_REFUND,
    "companyId": COMPANY,
    "caseId": CASE,
    "proposalId": REFUND_PROPOSAL,
    "action": "refund.issue",
    "evaluatedAt": T3,
    "policy": {"policyId": "refunds", "version": REFUND_POLICY_VERSION, "effectiveFrom": "2026-02-01T00:00:00.000Z"},
    "outcome": "require_approval",
    "reason": {
        "code": "approval_required",
        "detail": "Refunds above AUD 250.00 need approval from a refund approver.",
    },
    "parametersDigest": REFUND_DIGEST,
    "approvalRequirement": {"approverRole": "refund_approver", "threshold": {"amountMinor": 25000, "currency": "AUD"}},
}

refund_approval_pending = {
    "contractVersion": VERSION,
    "approvalId": REFUND_APPROVAL,
    "companyId": COMPANY,
    "caseId": CASE,
    "proposalId": REFUND_PROPOSAL,
    "decisionId": DECISION_REFUND,
    "parametersDigest": REFUND_DIGEST,
    "requestedAt": T3,
    "requestedBy": {"kind": "automation"},
    "requirement": {"approverRole": "refund_approver", "threshold": {"amountMinor": 25000, "currency": "AUD"}},
    "status": "pending",
}

refund_operation = {
    "contractVersion": VERSION,
    "operationId": REFUND_OPERATION,
    "operationKey": REFUND_KEY,
    "companyId": COMPANY,
    "caseId": CASE,
    "proposalId": REFUND_PROPOSAL,
    "action": "refund.issue",
    "parametersDigest": REFUND_DIGEST,
    "requestedAt": T4,
    "status": "pending",
    "statusDetail": "awaiting_approval",
    "attempts": [],
    "requiresReconciliation": False,
    "connector": {"connectorId": "payments-sandbox", "idempotentWrite": False, "lookupSupported": True},
}

unknown_operation = {
    "contractVersion": VERSION,
    "operationId": BOOKING_OPERATION,
    "operationKey": BOOKING_KEY,
    "companyId": COMPANY,
    "caseId": CASE,
    "proposalId": BOOKING_PROPOSAL,
    "action": "booking.update",
    "parametersDigest": BOOKING_DIGEST,
    "requestedAt": T4,
    "status": "unknown",
    "statusDetail": "timeout_after_write",
    "attempts": [{"attemptNumber": 1, "operationKey": BOOKING_KEY, "startedAt": T4, "outcome": "unknown"}],
    "requiresReconciliation": True,
    "connector": {"connectorId": "booking-sandbox", "idempotentWrite": True, "lookupSupported": True},
}

rejected_operation = {
    "contractVersion": VERSION,
    "operationId": BOOKING_OPERATION,
    "operationKey": BOOKING_KEY,
    "companyId": COMPANY,
    "caseId": CASE,
    "proposalId": BOOKING_PROPOSAL,
    "action": "booking.update",
    "parametersDigest": BOOKING_DIGEST,
    "requestedAt": T4,
    "status": "rejected",
    "statusDetail": "validation_failed",
    "attempts": [
        {"attemptNumber": 1, "operationKey": BOOKING_KEY, "startedAt": T4, "finishedAt": T5, "outcome": "rejected"}
    ],
    "requiresReconciliation": False,
    "connector": {"connectorId": "booking-sandbox", "idempotentWrite": True, "lookupSupported": True},
}

voice_participant = {
    "participantId": "77777777-0000-4000-8000-000000000001",
    "actorId": CUSTOMER,
    "role": "customer",
    "channelAddress": {"channel": "voice", "address": VOICE_ADDRESS},
    "verifiedAt": T0,
    "verificationId": VERIFICATION,
}

chat_participant = {
    "participantId": "77777777-0000-4000-8000-000000000002",
    "actorId": CUSTOMER,
    "role": "customer",
    "channelAddress": {"channel": "web_chat", "address": CHAT_ADDRESS},
    "verifiedAt": T4,
    "verificationId": VERIFICATION,
}


def booking_case(**overrides: Any) -> dict[str, Any]:
    case = {
        "contractVersion": VERSION,
        "caseId": CASE,
        "companyId": COMPANY,
        "status": "awaiting_backend",
        "createdAt": T0,
        "updatedAt": T4,
        "workflow": "update_booking",
        "request": {
            "summary": "Customer asked to move booking BK-88213 to Friday 6 March at 10:00.",
            "details": {"bookingId": BOOKING},
        },
        "primaryChannel": "voice",
        "owner": {"kind": "automation", "claimVersion": 1, "automationPaused": False},
        "participants": [copy.deepcopy(voice_participant), copy.deepcopy(chat_participant)],
        "linkedChannels": [
            {
                "channelAddress": {"channel": "web_chat", "address": CHAT_ADDRESS},
                "linkedAt": T4,
                "verificationId": VERIFICATION,
            }
        ],
        "verification": {"verificationId": VERIFICATION, "status": "succeeded", "expiresAt": EXPIRY},
        "decisions": [{"decisionId": DECISION_ALLOW, "outcome": "allow", "policyVersion": POLICY_VERSION}],
        "pendingActions": [
            {
                "operationId": BOOKING_OPERATION,
                "action": "booking.update",
                "status": "confirmed",
                "requiresReconciliation": False,
            }
        ],
        "lastConfirmedStep": {
            "stepId": "booking-change-1",
            "step": "outcome_confirmed",
            "recordedAt": T5,
            "operationId": BOOKING_OPERATION,
        },
    }
    case.update(copy.deepcopy(overrides))
    return case


def booking_snapshot(**overrides: Any) -> dict[str, Any]:
    snapshot = {
        "contractVersion": VERSION,
        "snapshotAt": T5,
        "actors": [copy.deepcopy(customer_actor), copy.deepcopy(operator_actor)],
        "case": booking_case(status="resolved"),
        "verification": copy.deepcopy(booking_verification),
        "proposal": copy.deepcopy(booking_proposal),
        "decision": copy.deepcopy(booking_decision),
        "operations": [copy.deepcopy(booking_operation)],
        "messages": [],
    }
    snapshot.update(copy.deepcopy(overrides))
    return snapshot


def refund_participants() -> list[dict[str, Any]]:
    participants = [copy.deepcopy(voice_participant), copy.deepcopy(chat_participant)]
    for participant in participants:
        participant["verificationId"] = UNKNOWN_VERIFICATION
    return participants


def refund_snapshot(**overrides: Any) -> dict[str, Any]:
    case = booking_case(
        status="awaiting_approval",
        workflow="issue_refund",
        request={
            "summary": "Customer asked for a refund of AUD 480.00 on payment 99999999.",
            "details": {"paymentId": PAYMENT},
        },
        decisions=[
            {"decisionId": DECISION_REFUND, "outcome": "require_approval", "policyVersion": REFUND_POLICY_VERSION}
        ],
        pendingActions=[
            {
                "operationId": REFUND_OPERATION,
                "action": "refund.issue",
                "status": "pending",
                "requiresReconciliation": False,
            }
        ],
        verification={"verificationId": UNKNOWN_VERIFICATION, "status": "succeeded", "expiresAt": EXPIRY},
        participants=refund_participants(),
        linkedChannels=[
            {
                "channelAddress": {"channel": "web_chat", "address": CHAT_ADDRESS},
                "linkedAt": T4,
                "verificationId": UNKNOWN_VERIFICATION,
            }
        ],
        lastConfirmedStep={
            "stepId": "refund-confirmed-1",
            "step": "parameters_confirmed",
            "recordedAt": T2,
            "operationId": REFUND_OPERATION,
        },
    )
    snapshot = {
        "contractVersion": VERSION,
        "snapshotAt": T4,
        "actors": [copy.deepcopy(customer_actor), copy.deepcopy(approver_actor)],
        "case": case,
        "verification": copy.deepcopy(refund_verification),
        "proposal": copy.deepcopy(refund_proposal),
        "decision": copy.deepcopy(refund_decision),
        "approval": copy.deepcopy(refund_approval_pending),
        "operations": [copy.deepcopy(refund_operation)],
    }
    snapshot.update(copy.deepcopy(overrides))
    return snapshot


# -- valid documents ------------------------------------------------------

inbound_web_chat = {
    "contractVersion": VERSION,
    "messageId": "22222222-0000-4000-8000-000000000001",
    "companyId": COMPANY,
    "delivery": {
        "channel": "web_chat",
        "deliveryId": "wc-2026-03-04-0001",
        "receivedAt": T0,
        "provider": "web-chat",
        "authenticated": True,
        "attempts": 1,
    },
    "from": {"channel": "web_chat", "address": CHAT_ADDRESS},
    "contentType": "text",
    "text": "I need to move my booking to Friday.",
    "consent": {"status": "not_requested"},
}

inbound_voice = {
    "contractVersion": VERSION,
    "messageId": "22222222-0000-4000-8000-000000000002",
    "companyId": COMPANY,
    "delivery": {
        "channel": "voice",
        "deliveryId": "voice-call-3f9a12-0001",
        "receivedAt": T0,
        "provider": "au-voice",
        "authenticated": True,
        "attempts": 1,
    },
    "from": {"channel": "voice", "address": VOICE_ADDRESS},
    "contentType": "audio_transcript",
    "text": "I need to move my booking to Friday please, and send me a text message to confirm.",
    "consent": {"status": "granted", "capturedAt": T2, "consentId": "33333333-0000-4000-8000-000000000001"},
}

inbound_sms = {
    "contractVersion": VERSION,
    "messageId": "22222222-0000-4000-8000-000000000003",
    "companyId": COMPANY,
    "delivery": {
        "channel": "sms",
        "deliveryId": "sms-2026-03-04-8891",
        "receivedAt": T6,
        "provider": "au-sms",
        "authenticated": True,
        "attempts": 1,
    },
    "from": {"channel": "sms", "address": VOICE_ADDRESS},
    "caseId": CASE,
    "senderActorId": CUSTOMER,
    "contentType": "text",
    "text": "Thanks, the new time works.",
}

add("valid/actor.customer-booking.json", "actor", customer_actor, "A verified customer with authority over one booking and payment.")
add("valid/actor.operator-approver.json", "actor", approver_actor, "An operator authenticated by SSO with approval authority on the case.")
add("valid/inbound-message.web-chat.json", "inbound-message", inbound_web_chat, "A web chat message before identity is established: no case is attached.")
add(
    "valid/inbound-message.voice-transcript.json",
    "inbound-message",
    inbound_voice,
    "An inbound call transcript on an Australian number with consent to reply by SMS.",
)
add(
    "valid/inbound-message-batch.unique-deliveries.json",
    "inbound-message-batch",
    {
        "contractVersion": VERSION,
        "receivedAt": T6,
        "messages": [copy.deepcopy(inbound_web_chat), copy.deepcopy(inbound_voice), copy.deepcopy(inbound_sms)],
    },
    "Three deliveries across channels with distinct delivery keys.",
)
add(
    "valid/outbound-message.action-confirmed.json",
    "outbound-message",
    {
        "contractVersion": VERSION,
        "messageId": "44444444-0000-4000-8000-000000000001",
        "companyId": COMPANY,
        "caseId": CASE,
        "inReplyToMessageId": "22222222-0000-4000-8000-000000000002",
        "to": {"channel": "sms", "address": VOICE_ADDRESS},
        "createdAt": T5,
        "status": "sent",
        "content": {
            "kind": "readback",
            "text": "Your booking is moved to Friday 6 March at 10:00. Reference BK-88213.",
        },
        "resolutionClaim": {"kind": "action_confirmed", "operationId": BOOKING_OPERATION, "externalReference": REFERENCE},
    },
    "A reply that reports the confirmed change with the backend reference.",
)
add(
    "valid/outbound-message.pending-update.json",
    "outbound-message",
    {
        "contractVersion": VERSION,
        "messageId": "44444444-0000-4000-8000-000000000002",
        "companyId": COMPANY,
        "caseId": CASE,
        "to": {"channel": "voice", "address": VOICE_ADDRESS},
        "createdAt": T4,
        "status": "sent",
        "content": {
            "kind": "text",
            "text": "We have submitted your refund of AUD 480.00. Settlement is still pending with the processor.",
        },
        "resolutionClaim": {"kind": "pending_update", "operationId": REFUND_OPERATION, "reason": "backend_pending"},
    },
    "A submitted refund is reported as pending, not as resolved.",
)
add(
    "valid/outbound-message.answer-from-record.json",
    "outbound-message",
    {
        "contractVersion": VERSION,
        "messageId": "44444444-0000-4000-8000-000000000003",
        "companyId": COMPANY,
        "caseId": CASE,
        "to": {"channel": "voice", "address": VOICE_ADDRESS},
        "createdAt": T1,
        "status": "delivered",
        "content": {"kind": "text", "text": "Your booking is Thursday 5 March at 09:00."},
        "resolutionClaim": {"kind": "answer_from_record", "sourceRecord": "booking-sandbox.bookings", "readAt": T1},
    },
    "A question answered from the current booking record.",
)
add(
    "valid/verification.succeeded-booking.json",
    "verification",
    booking_verification,
    "A succeeded challenge scoped to booking.update on one booking, with no secrets recorded.",
)
add(
    "valid/action-proposal.confirmed-booking.json",
    "action-proposal",
    booking_proposal,
    "A booking change proposal whose confirmation is bound to its parameter digest.",
)
add(
    "valid/confirmation.booking-change.json",
    "confirmation",
    booking_confirmation,
    "Confirmed parameters for the booking change, with the material effects explained first.",
)
add(
    "valid/policy-decision.allow-booking.json",
    "policy-decision",
    booking_decision,
    "Policy version 3.2.0 allows this booking change.",
)
add(
    "valid/policy-decision.require-approval-refund.json",
    "policy-decision",
    {
        "contractVersion": VERSION,
        "decisionId": DECISION_REFUND,
        "companyId": COMPANY,
        "caseId": CASE,
        "proposalId": REFUND_PROPOSAL,
        "action": "refund.issue",
        "evaluatedAt": T3,
        "policy": {"policyId": "refunds", "version": REFUND_POLICY_VERSION, "effectiveFrom": "2026-02-01T00:00:00.000Z"},
        "outcome": "require_approval",
        "reason": {"code": "approval_required", "detail": "Refunds above AUD 250.00 need a refund approver."},
        "parametersDigest": REFUND_DIGEST,
        "approvalRequirement": {
            "approverRole": "refund_approver",
            "threshold": {"amountMinor": 25000, "currency": "AUD"},
        },
    },
    "A refund above the approval threshold requires an operator approval.",
)
add(
    "valid/policy-decision.review-conflicting-rules.json",
    "policy-decision",
    {
        "contractVersion": VERSION,
        "decisionId": DECISION_REVIEW,
        "companyId": COMPANY,
        "caseId": CASE,
        "proposalId": REFUND_PROPOSAL,
        "action": "refund.issue",
        "evaluatedAt": T3,
        "policy": {"policyId": "refunds", "version": REFUND_POLICY_VERSION},
        "outcome": "review",
        "reason": {
            "code": "conflicting_rules",
            "detail": "Two refund limits apply to this payment and they disagree.",
        },
        "parametersDigest": REFUND_DIGEST,
        "conflicts": [
            {"ruleId": "refund-limit-au", "description": "Australian refunds are capped at AUD 500.00."},
            {"ruleId": "refund-limit-global", "description": "Global refunds are capped at AUD 400.00."},
        ],
    },
    "Conflicting rules route the decision to review instead of an automatic outcome.",
)
add("valid/approval.pending-refund.json", "approval", refund_approval_pending, "An approval request awaiting an operator.")
add(
    "valid/approval.approved-refund.json",
    "approval",
    patched(
        refund_approval_pending,
        status="approved",
        decision={
            "decidedBy": {"actorId": APPROVER, "role": "refund_approver"},
            "decidedAt": T4,
            "note": "Customer eligible; refund matches the original payment.",
        },
        authorization={"validUntil": EXPIRY},
    ),
    "An approval granted by an operator holding the required role.",
)
add("valid/operation.confirmed-booking.json", "operation", booking_operation, "A confirmed booking change with the backend reference.")
add(
    "valid/operation.unknown-after-timeout.json",
    "operation",
    unknown_operation,
    "A timeout after the write: the outcome is unknown and must be reconciled, not retried.",
)
add(
    "valid/operation.rejected-booking.json",
    "operation",
    rejected_operation,
    "A definitive rejection: the backend refused and nothing was written.",
)
add(
    "valid/handoff.operator-accepted.json",
    "handoff",
    {
        "contractVersion": VERSION,
        "handoffId": HANDOFF,
        "companyId": COMPANY,
        "caseId": CASE,
        "createdAt": T5,
        "reason": "uncertain_operation",
        "status": "accepted",
        "requestedBy": {"kind": "automation"},
        "assignedTo": {"operatorId": OPERATOR, "queueId": "concierge-review"},
        "summary": {
            "request": "Move booking BK-88213 to Friday 6 March at 10:00.",
            "verificationStatus": "verified",
            "policyDecisionId": DECISION_ALLOW,
            "attemptedOperationIds": [BOOKING_OPERATION],
            "nextStep": "Check the booking record for BK-88213, then confirm the new time with the customer.",
        },
        "automationPaused": True,
        "acceptedAt": T6,
    },
    "An operator accepted the case, so automated writes are paused.",
)
add("valid/case.booking-change-open.json", "case", booking_case(), "A booking change case with a verified cross-channel participant.")
add(
    "valid/case.request-opened.json",
    "case",
    booking_case(
        status="open",
        updatedAt=T0,
        primaryChannel="web_chat",
        participants=[{
            "participantId": chat_participant["participantId"],
            "role": "customer",
            "channelAddress": chat_participant["channelAddress"],
        }],
        linkedChannels=[],
        verification={"verificationId": VERIFICATION, "status": "pending", "expiresAt": EXPIRY},
        decisions=[],
        pendingActions=[],
        lastConfirmedStep={"stepId": "case-opened", "step": "request_opened", "recordedAt": T0},
    ),
    "A newly opened booking request awaiting identity verification.",
)
add(
    "valid/case-snapshot.booking-confirmed.json",
    "case-snapshot",
    booking_snapshot(),
    "A completed booking change: verification, confirmation, decision and confirmed operation agree.",
)
add(
    "valid/case-snapshot.refund-awaiting-approval.json",
    "case-snapshot",
    refund_snapshot(),
    "A refund above the threshold: confirmation captured, approval pending, no payment instruction yet.",
)
add(
    "valid/case-snapshot.unknown-outcome-handoff.json",
    "case-snapshot",
    booking_snapshot(
        snapshotAt=T6,
        case=booking_case(
            status="awaiting_operator",
            owner={"kind": "operator", "ownerId": OPERATOR, "claimedAt": T6, "claimVersion": 2, "automationPaused": True},
            pendingActions=[
                {
                    "operationId": BOOKING_OPERATION,
                    "action": "booking.update",
                    "status": "unknown",
                    "requiresReconciliation": True,
                }
            ],
            lastConfirmedStep={
                "stepId": "booking-change-1",
                "step": "dispatched",
                "recordedAt": T4,
                "operationId": BOOKING_OPERATION,
            },
        ),
        operations=[copy.deepcopy(unknown_operation)],
        handoff={
                "contractVersion": VERSION,
                "handoffId": HANDOFF,
                "companyId": COMPANY,
                "caseId": CASE,
                "createdAt": T5,
                "reason": "uncertain_operation",
                "status": "in_progress",
                "requestedBy": {"kind": "automation"},
                "assignedTo": {"operatorId": OPERATOR},
                "summary": {
                    "request": "Move booking BK-88213 to Friday 6 March at 10:00.",
                    "verificationStatus": "verified",
                    "policyDecisionId": DECISION_ALLOW,
                    "attemptedOperationIds": [BOOKING_OPERATION],
                    "nextStep": "Look up BK-88213 in the booking system before changing it again.",
                },
                "automationPaused": True,
                "acceptedAt": T6,
            },
    ),
    "The call dropped after the write timed out: the case is with an operator and the outcome is uncertain.",
)
add(
    "valid/connector-request.read-booking.json",
    "connector-request",
    {
        "contractVersion": VERSION,
        "invocationId": "55555555-0000-4000-8000-000000000001",
        "connectorId": "booking-sandbox",
        "operation": "read",
        "companyId": COMPANY,
        "caseId": CASE,
        "requestedAt": T1,
        "correlationId": "case-6b6a5f4e-read-1",
        "payload": {"bookingId": BOOKING, "includeAvailability": True},
    },
    "A scoped read of the booking and its availability.",
)
add(
    "valid/connector-request.execute-booking.json",
    "connector-request",
    {
        "contractVersion": VERSION,
        "invocationId": "55555555-0000-4000-8000-000000000002",
        "connectorId": "booking-sandbox",
        "operation": "execute",
        "companyId": COMPANY,
        "caseId": CASE,
        "action": "booking.update",
        "operationId": BOOKING_OPERATION,
        "operationKey": BOOKING_KEY,
        "parametersDigest": BOOKING_DIGEST,
        "requestedAt": T4,
        "correlationId": "case-6b6a5f4e-dispatch-1",
        "payload": BOOKING_PARAMETERS,
    },
    "An approved write carrying the idempotency key.",
)
add(
    "valid/connector-request.lookup-booking.json",
    "connector-request",
    {
        "contractVersion": VERSION,
        "invocationId": "55555555-0000-4000-8000-000000000003",
        "connectorId": "booking-sandbox",
        "operation": "lookup",
        "companyId": COMPANY,
        "caseId": CASE,
        "operationId": BOOKING_OPERATION,
        "operationKey": BOOKING_KEY,
        "requestedAt": T6,
        "correlationId": "case-6b6a5f4e-reconcile-1",
        "payload": {},
    },
    "A status lookup for an operation whose outcome is unknown.",
)
add(
    "valid/connector-response.execute-confirmed.json",
    "connector-response",
    {
        "contractVersion": VERSION,
        "invocationId": "55555555-0000-4000-8000-000000000002",
        "connectorId": "booking-sandbox",
        "operation": "execute",
        "observedAt": T5,
        "status": "ok",
        "externalReference": REFERENCE,
        "data": {"bookingId": BOOKING, "date": "2026-03-06", "startTime": "10:00"},
    },
    "The backend applied the change and returned its reference.",
)
add(
    "valid/connector-response.lookup-found.json",
    "connector-response",
    {
        "contractVersion": VERSION,
        "invocationId": "55555555-0000-4000-8000-000000000003",
        "connectorId": "booking-sandbox",
        "operation": "lookup",
        "observedAt": T6,
        "status": "ok",
        "lookup": {"found": True, "operationKey": BOOKING_KEY, "status": "confirmed", "externalReference": REFERENCE},
    },
    "The lookup resolves an unknown outcome without a second write.",
)
add(
    "valid/connector-response.execute-unknown.json",
    "connector-response",
    {
        "contractVersion": VERSION,
        "invocationId": "55555555-0000-4000-8000-000000000004",
        "connectorId": "booking-sandbox",
        "operation": "execute",
        "observedAt": T5,
        "status": "unknown",
        "error": {
            "code": "gateway_timeout",
            "detail": "The booking provider did not respond before the deadline.",
            "retryable": False,
        },
    },
    "A timeout is an unknown outcome, never a rejection and never a retry.",
)
add(
    "valid/audit-event.operation-result.json",
    "audit-event",
    {
        "contractVersion": VERSION,
        "eventId": "66666666-0000-4000-8000-000000000001",
        "companyId": COMPANY,
        "caseId": CASE,
        "occurredAt": T5,
        "kind": "operation_result_recorded",
        "actorId": CUSTOMER,
        "operationId": BOOKING_OPERATION,
        "details": {"status": "confirmed", "externalReference": REFERENCE, "policyVersion": POLICY_VERSION},
    },
    "The audit record that ties the confirmed write to its policy and reference.",
)

# -- invalid documents ----------------------------------------------------

add(
    "invalid/inbound-message.missing-delivery.json",
    "inbound-message",
    without(inbound_web_chat, "delivery"),
    "A message without a delivery record cannot be deduplicated.",
    "schema",
)
add(
    "invalid/inbound-message-batch.duplicate-delivery.json",
    "inbound-message-batch",
    {
        "contractVersion": VERSION,
        "receivedAt": T6,
        "messages": [copy.deepcopy(inbound_voice), copy.deepcopy(inbound_voice)],
    },
    "A repeated delivery must not create a second event or a second reply.",
    "unique_channel_delivery",
)
add(
    "invalid/outbound-message.invented-reference.json",
    "outbound-message",
    {
        "contractVersion": VERSION,
        "messageId": "44444444-0000-4000-8000-000000000001",
        "companyId": COMPANY,
        "caseId": CASE,
        "to": {"channel": "sms", "address": VOICE_ADDRESS},
        "createdAt": T5,
        "status": "sent",
        "content": {"kind": "text", "text": "Your booking is moved."},
        "resolutionClaim": {"kind": "action_confirmed", "operationId": BOOKING_OPERATION, "externalReference": ""},
    },
    "A reply may not claim a confirmed change without the backend reference.",
    "schema",
)
add(
    "invalid/action-proposal.digest-mismatch.json",
    "action-proposal",
    patched(booking_proposal, parametersDigest=REFUND_DIGEST),
    "The digest must match the canonical encoding of the proposal's own parameters.",
    "parameter_binding",
)
secret_parameters = {
    "bookingId": BOOKING,
    "serviceId": SERVICE,
    "toSlot": {"date": "2026-03-06", "startTime": "10:00"},
    "otp": "123456",
}
add(
    "invalid/action-proposal.secret-in-parameters.json",
    "action-proposal",
    without(
        patched(
            booking_proposal,
            parameters=secret_parameters,
            parametersDigest=parameters_digest(secret_parameters),
            status="awaiting_confirmation",
        ),
        "confirmation",
    ),
    "A verification secret must never be recorded in the action parameters.",
    "forbidden_verification_secrets",
)

changed_refund_parameters = patched(REFUND_PARAMETERS, amountMinor=96000)
changed_refund_digest = parameters_digest(changed_refund_parameters)
add(
    "invalid/case-snapshot.changed-refund-amount.json",
    "case-snapshot",
    refund_snapshot(
        proposal=patched(
            refund_proposal,
            parameters=changed_refund_parameters,
            parametersDigest=changed_refund_digest,
            confirmation=patched(
                refund_confirmation,
                parametersDigest=changed_refund_digest,
            ),
        ),
        decision=patched(refund_decision, parametersDigest=changed_refund_digest),
    ),
    "The amount changed after approval, so the approval no longer authorises the refund.",
    "approval_binding",
)
add(
    "invalid/case-snapshot.expired-verification.json",
    "case-snapshot",
    booking_snapshot(
        verification=patched(
            booking_verification,
            expiresAt=BEFORE_EXPIRY,
            completedAt="2026-03-04T02:09:00.000Z",
        ),
        case=booking_case(verification={"verificationId": VERIFICATION, "status": "succeeded", "expiresAt": BEFORE_EXPIRY}),
    ),
    "The verification expired before the write was requested.",
    "verification_freshness",
)
add(
    "invalid/case-snapshot.unauthorized-approval.json",
    "case-snapshot",
    refund_snapshot(
        approval=patched(
            refund_approval_pending,
            status="approved",
            decision={
                "decidedBy": {"actorId": CUSTOMER, "role": "refund_approver"},
                "decidedAt": T4,
            },
        )
    ),
    "An approval given by the customer, who has no approval authority, must be rejected.",
    "approval_authority",
)
add(
    "invalid/case-snapshot.handoff-without-pause.json",
    "case-snapshot",
    booking_snapshot(
        case=booking_case(
            status="awaiting_operator",
            owner={"kind": "automation", "claimVersion": 1, "automationPaused": False},
        ),
        handoff={
            "contractVersion": VERSION,
            "handoffId": HANDOFF,
            "companyId": COMPANY,
            "caseId": CASE,
            "createdAt": T5,
            "reason": "customer_request",
            "status": "accepted",
            "requestedBy": {"kind": "customer", "actorId": CUSTOMER},
            "assignedTo": {"operatorId": OPERATOR},
            "summary": {
                "request": "Move booking BK-88213 to Friday 6 March at 10:00.",
                "verificationStatus": "verified",
                "attemptedOperationIds": [],
                "nextStep": "Call the customer back.",
            },
            "automationPaused": False,
            "acceptedAt": T6,
        },
    ),
    "An accepted handoff must pause automated writes and give the case to the operator.",
    "handoff_pauses_automation",
)
add(
    "invalid/case-snapshot.duplicate-confirmation.json",
    "case-snapshot",
    booking_snapshot(
        operations=[
            copy.deepcopy(booking_operation),
            without(
                patched(
                    booking_operation,
                    operationId=BOOKING_OPERATION_SECOND,
                    status="pending",
                    statusDetail="awaiting_dispatch",
                    attempts=[],
                    requiresReconciliation=False,
                ),
                "externalReference",
                "lastReconciledAt",
            ),
        ]
    ),
    "Two channels confirmed the same change; both attempts must share one operation key.",
    "idempotent_operation_key",
)
add(
    "invalid/case.channel-without-verification.json",
    "case",
    patched(
        booking_case(),
        linkedChannels=[
            {
                "channelAddress": {"channel": "web_chat", "address": CHAT_ADDRESS},
                "linkedAt": T4,
                "verificationId": VERIFICATION,
            },
            {
                "channelAddress": {"channel": "email", "address": INBOX_ADDRESS},
                "linkedAt": T4,
                "verificationId": UNKNOWN_VERIFICATION,
            },
        ],
        participants=[
            copy.deepcopy(voice_participant),
            copy.deepcopy(chat_participant),
            {
                "participantId": "77777777-0000-4000-8000-000000000003",
                "role": "observer",
                "channelAddress": {"channel": "email", "address": INBOX_ADDRESS},
            },
        ],
    ),
    "A shared inbox cannot be linked to the case without a verified participant.",
    "case_channel_continuity",
)
add(
    "invalid/policy-decision.review-without-conflicts.json",
    "policy-decision",
    {
        "contractVersion": VERSION,
        "decisionId": DECISION_REVIEW,
        "companyId": COMPANY,
        "caseId": CASE,
        "proposalId": REFUND_PROPOSAL,
        "action": "refund.issue",
        "evaluatedAt": T3,
        "policy": {"policyId": "refunds", "version": REFUND_POLICY_VERSION},
        "outcome": "review",
        "reason": {"code": "missing_rule", "detail": "No rule covers this payment method."},
        "parametersDigest": REFUND_DIGEST,
    },
    "A review outcome without a recorded conflict cannot be audited.",
    "policy_outcome_consistency",
)
add(
    "invalid/operation.unknown-not-reconcilable.json",
    "operation",
    patched(unknown_operation, requiresReconciliation=False),
    "An unknown outcome always requires reconciliation.",
    "operation_outcome_consistency",
)
add(
    "invalid/operation.rejected-with-reference.json",
    "operation",
    patched(rejected_operation, externalReference=REFERENCE),
    "A rejection means nothing was written, so it cannot carry a backend reference.",
    "operation_outcome_consistency",
)
add(
    "invalid/connector-request.execute-without-key.json",
    "connector-request",
    {
        "contractVersion": VERSION,
        "invocationId": "55555555-0000-4000-8000-000000000002",
        "connectorId": "booking-sandbox",
        "operation": "execute",
        "companyId": COMPANY,
        "caseId": CASE,
        "action": "booking.update",
        "operationId": BOOKING_OPERATION,
        "parametersDigest": BOOKING_DIGEST,
        "requestedAt": T4,
        "correlationId": "case-6b6a5f4e-dispatch-1",
        "payload": BOOKING_PARAMETERS,
    },
    "An execute without an operation key cannot be deduplicated or looked up.",
    "connector_request_shape",
)
add(
    "invalid/connector-response.unknown-retryable.json",
    "connector-response",
    {
        "contractVersion": VERSION,
        "invocationId": "55555555-0000-4000-8000-000000000004",
        "connectorId": "booking-sandbox",
        "operation": "execute",
        "observedAt": T5,
        "status": "unknown",
        "error": {"code": "gateway_timeout", "detail": "No response in time.", "retryable": True},
    },
    "An unknown outcome is resolved by lookup, so it must not be marked retryable.",
    "connector_response_consistency",
)


def main() -> None:
    for stale in FIXTURE_DIRECTORY.glob("*/*.json"):
        stale.unlink()
    manifest: list[dict[str, Any]] = []
    for fixture in FIXTURES:
        write_fixture(fixture["path"], fixture["document"])
        manifest.append({key: fixture[key] for key in ("id", "schema", "path", "expect", "note")})
    manifest.sort(key=lambda entry: entry["path"])
    document = {
        "contractVersion": VERSION,
        "description": (
            "Shared fixtures for the teekirol concierge contracts. Every entry is validated by the "
            "TypeScript tests and by tools/verify_fixtures.py; an invalid entry names the check it trips."
        ),
        "fixtures": manifest,
    }
    path = Path(FIXTURE_DIRECTORY) / "manifest.json"
    path.write_text(json.dumps(document, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    valid = sum(1 for entry in manifest if entry["expect"]["valid"])
    print(f"wrote {len(manifest)} fixtures ({valid} valid, {len(manifest) - valid} invalid) to {FIXTURE_DIRECTORY}")


if __name__ == "__main__":
    main()
