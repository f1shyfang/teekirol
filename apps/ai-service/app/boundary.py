"""The checked entry boundary of the conversation service.

`/v1/turns` and its results endpoints accept an authenticated actor, a scoped verification and
a live booking read, so they are not a public API. A bearer token alone says "this caller is
allowed to knock"; it says nothing about *which tenant* the call is for, and it does not bind
the request to the bytes that were actually sent. This module supplies that binding:

- the tenant comes from a signature that covers the exact method, path, tenant, request id,
  logical stage, issue time and body bytes, so a body field can never select the company and a
  header cannot be rewritten under a signature that did not cover it;
- the signature is short-lived, so a captured call stops being replayable;
- the signing key is derived from the fixture-only service credential with domain separation,
  or from a separately named synthetic setting. It is never logged, returned or stored;
- the body is screened for shape, size and content before the service sees it, and only a
  typed projection of the allowlisted facts is passed on.

Nothing here imports a web framework or a validation library: the module is stdlib only so the
same functions can be exercised directly, and so the signature and screening rules can be
compared against the TypeScript implementation from `@teekirol/guardrails` with one fixture.

Refusals never carry the submitted value. A caller learns a bounded code and fixed copy; the
service learns nothing about a submission it refused.
"""

from __future__ import annotations

import hashlib
import hmac
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Mapping

# Domain separation for the key and for the signed message. Both ends derive the same key from
# the same fixture secret, and neither can reuse it for an unrelated purpose.
KEY_DOMAIN = "teekirol/ai-service/request-binding/key/v1"
MESSAGE_DOMAIN = "teekirol/ai-service/request-binding/message/v1"
SIGNATURE_VERSION = "v1"

# The logical operation a call performs. It is signed, so a caller cannot take a signature it
# obtained for one operation and present it on another route that happens to share a body.
STAGE_TURN = "turn"
STAGE_TURN_READ = "turn_read"
STAGE_RESULTS = "results"
STAGE_RESULTS_READ = "results_read"
# The read-only held-reply handler. It is its own stage because its body is a closed held-turn
# view — no actor, case, proposal, operation or handoff — so a signature obtained for a turn
# cannot be presented on it, and a reply draft cannot be asked for under a turn's binding.
STAGE_HELD_REPLY = "held_reply"
STAGES = frozenset(
    {STAGE_TURN, STAGE_TURN_READ, STAGE_RESULTS, STAGE_RESULTS_READ, STAGE_HELD_REPLY}
)

HEADER_COMPANY = "x-teekirol-company"
HEADER_REQUEST_ID = "x-teekirol-request-id"
HEADER_ISSUED_AT = "x-teekirol-issued-at"
HEADER_SIGNATURE = "x-teekirol-signature"

# A captured request is useful for at most this long. Shorter than a human retry, longer than
# any clock difference this process can have with its own composition root.
MAX_CLOCK_SKEW_SECONDS = 300

# Mirrors `CODE_CEILINGS.messageBodyCodeUnits` in `@teekirol/shared-types`. The parity fixture
# `packages/shared-types/fixtures/boundary/v1/boundary-cases.json` holds both numbers.
MAX_BODY_CODE_UNITS = 8_000

# The fields one turn may carry. Anything else is refused rather than ignored: an unexpected
# field is how a caller smuggles routing data or raw artifacts into the model's context.
TURN_KEYS = frozenset(
    {
        "contractVersion",
        "companyId",
        "caseId",
        "messageId",
        "channel",
        "sender",
        "text",
        "contentType",
        "requestedAt",
        "actor",
        "case",
        "verification",
        "proposal",
        "operations",
        "handoff",
        "live",
        "provider",
    }
)

RESULTS_KEYS = frozenset({"observedAt", "results", "channel", "sender"})

# The whole shape of one held-turn view. It is a closed set of primitives on purpose: there is no
# field here for a raw case, a sender, a proposal, an operation, a handoff, a provider fact, a
# proof, a grant or a credential, so a caller cannot widen what the model may see by adding one.
HELD_REPLY_KEYS = frozenset(
    {
        "contractVersion",
        "companyId",
        "channel",
        "caseId",
        "conversationId",
        "messageId",
        "requestedAt",
        "text",
        "requestSummary",
    }
)

# The one channel a held turn is admitted on. A view for any other channel is not served here.
HELD_REPLY_CHANNEL = "web_chat"

# Mirrors `HELD_TURN_MAX_SUMMARY_UNITS` in `apps/api/src/conversations/held-reply.ts`.
MAX_SUMMARY_CODE_UNITS = 500

# Raw artifacts are never accepted over this boundary. Audio, attachments and pre-rendered
# payloads are bounded and checked by the owning adapter instead.
ARTIFACT_KEYS = frozenset(
    {
        "audio",
        "audiobytes",
        "attachment",
        "attachments",
        "artifact",
        "artifacts",
        "attachmentdata",
        "raw",
        "rawbody",
        "rawtext",
        "rawtranscript",
        "body",
        "payload",
        "stt",
        "transcript",
    }
)

# Same set of forbidden record keys as `FORBIDDEN_RECORD_KEY_PATTERN` in shared-types.
SECRET_KEY_PATTERN = re.compile(
    r"^(otp|otp_?code|one_?time_?code|pin|passcode|password|secret|verification_?secret"
    r"|security_?answer|card_?number|full_?card_?number|pan|cvv|cvc|track_?data)$",
    re.IGNORECASE,
)

UUID_PATTERN = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE
)

_CONTENT_TYPES = frozenset({"text"})
_ISSUED_AT_FORMATS = ("%Y-%m-%dT%H:%M:%S.%fZ", "%Y-%m-%dT%H:%M:%SZ")


@dataclass(frozen=True)
class RequestBinding:
    """The authenticated scope of one request, taken from its signature.

    `company_id` is `None` only in the explicitly injected local test mode described in
    `authenticate`: that app has no credential, so nothing can authenticate a tenant. A normal
    start of the service has no credential either, and there every `/v1/*` call is refused.
    """

    company_id: str | None
    request_id: str
    issued_at: str
    signed: bool


@dataclass(frozen=True)
class Refusal:
    """A content-free refusal: a status, a bounded code and fixed copy."""

    status: int
    code: str
    detail: str


def derive_signing_key(secret: str) -> bytes:
    """The request-binding key for one configured fixture secret.

    The secret is the fixture-only service credential (or the separately named synthetic
    setting); this derivation keeps it out of the message and stops the same bytes being usable
    for another purpose.
    """
    if not isinstance(secret, str) or len(secret) < 16:
        raise ValueError("the boundary secret must carry at least 16 characters")
    return hmac.new(secret.encode("utf-8"), KEY_DOMAIN.encode("utf-8"), hashlib.sha256).digest()


def body_digest(body: bytes) -> str:
    return hashlib.sha256(body).hexdigest()


def signing_message(
    *,
    method: str,
    path: str,
    company_id: str,
    request_id: str,
    stage: str,
    issued_at: str,
    body: bytes,
) -> bytes:
    """The exact bytes the signature covers.

    Newline-joined fields are unambiguous here because every part has a fixed shape: an
    upper-case method, an absolute path, a UUID, a request id, a bounded stage name, an ISO
    instant and a hex digest. The digest binds the exact bytes sent, so no JSON
    canonicalisation difference between runtimes can make two different bodies share one
    signature. The request id and the stage are signed as well: a captured envelope cannot be
    presented under another request id, or on another logical operation, by rewriting a header.
    """
    return "\n".join(
        [
            MESSAGE_DOMAIN,
            method.upper(),
            path,
            company_id.lower(),
            request_id.lower(),
            stage,
            issued_at,
            body_digest(body),
        ]
    ).encode("utf-8")


def sign_request(
    key: bytes,
    *,
    method: str,
    path: str,
    company_id: str,
    request_id: str,
    stage: str,
    issued_at: str,
    body: bytes,
) -> str:
    message = signing_message(
        method=method,
        path=path,
        company_id=company_id,
        request_id=request_id,
        stage=stage,
        issued_at=issued_at,
        body=body,
    )
    return f"{SIGNATURE_VERSION}={hmac.new(key, message, hashlib.sha256).hexdigest()}"


def parse_issued_at(value: str) -> datetime | None:
    for pattern in _ISSUED_AT_FORMATS:
        try:
            parsed = datetime.strptime(value, pattern)
        except (TypeError, ValueError):
            continue
        return parsed.replace(tzinfo=timezone.utc)
    return None


def _header(headers: Mapping[str, str], name: str) -> str | None:
    value = headers.get(name)
    if value is None:
        return None
    return value.strip() or None


def authenticate(
    headers: Mapping[str, str],
    *,
    method: str,
    path: str,
    stage: str,
    body: bytes,
    key: bytes | None,
    now: datetime | None = None,
    allow_unsigned: bool = False,
) -> tuple[RequestBinding | None, Refusal | None]:
    """Authenticate the request before anything in the body is trusted.

    The tenant is read from the signed header, never from the JSON body. A listener with no
    request-binding credential refuses every call rather than accepting an unsigned one: a
    normal start of this service has no credential, so "no key" must not mean "no check".
    `allow_unsigned` exists only for an explicitly injected test app; the production entry
    point never sets it.
    """
    if key is None:
        if not allow_unsigned:
            # Nothing can authenticate this call, so nothing about it is trusted.
            return None, Refusal(
                503,
                "request_binding_unavailable",
                "this service has no request-binding credential",
            )
        company_id = _header(headers, HEADER_COMPANY)
        if company_id is not None and not UUID_PATTERN.match(company_id):
            return None, Refusal(401, "unauthenticated", "a signed tenant scope is required")
        return (
            RequestBinding(
                company_id=None if company_id is None else company_id.lower(),
                request_id=_header(headers, HEADER_REQUEST_ID) or "",
                issued_at=_header(headers, HEADER_ISSUED_AT) or "",
                signed=False,
            ),
            None,
        )

    company_id = _header(headers, HEADER_COMPANY)
    request_id = _header(headers, HEADER_REQUEST_ID)
    issued_at = _header(headers, HEADER_ISSUED_AT)
    signature = _header(headers, HEADER_SIGNATURE)
    if company_id is None or request_id is None or issued_at is None or signature is None:
        return None, Refusal(401, "unauthenticated", "a signed tenant scope is required")
    if not UUID_PATTERN.match(company_id) or not UUID_PATTERN.match(request_id):
        return None, Refusal(401, "unauthenticated", "a signed tenant scope is required")
    if stage not in STAGES:
        return None, Refusal(401, "unauthenticated", "a signed tenant scope is required")

    issued = parse_issued_at(issued_at)
    if issued is None:
        return None, Refusal(401, "unauthenticated", "a signed tenant scope is required")
    moment = now or datetime.now(timezone.utc)
    if abs((moment - issued).total_seconds()) > MAX_CLOCK_SKEW_SECONDS:
        # A stale or future-dated call is refused before its body is parsed.
        return None, Refusal(401, "unauthenticated", "the request binding has expired")

    expected = sign_request(
        key,
        method=method,
        path=path,
        company_id=company_id,
        request_id=request_id,
        stage=stage,
        issued_at=issued_at,
        body=body,
    )
    if not hmac.compare_digest(expected, signature):
        return None, Refusal(401, "unauthenticated", "a signed tenant scope is required")
    return (
        RequestBinding(
            company_id=company_id.lower(),
            request_id=request_id.lower(),
            issued_at=issued_at,
            signed=True,
        ),
        None,
    )


def utf16_length(text: str) -> int:
    """UTF-16 code units, matching the JavaScript `String.length` the ceilings are stated in.

    Text that cannot be encoded is not measurable: a lone surrogate has no single UTF-8 form,
    so every other length check in the platform would describe a different string.
    """
    return len(text.encode("utf-16-le")) // 2


def is_well_formed(text: str) -> bool:
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def screen_body(payload: Any, *, allowed_keys: frozenset[str] = TURN_KEYS) -> Refusal | None:
    """Refuse an authenticated submission whose untrusted shape is not the expected one.

    The shape is checked once, under the authenticated scope, before any content decision. The
    refusal names a bounded code and never repeats the submission.
    """
    if not isinstance(payload, Mapping):
        return Refusal(422, "invalid_request_shape", "the request body must be an object")
    unexpected = [key for key in payload if key not in allowed_keys]
    if unexpected:
        return Refusal(422, "invalid_request_shape", "the request body carries an unexpected field")
    return None


def screen_turn(payload: Mapping[str, Any]) -> Refusal | None:
    """Bound and check the turn's content: mandatory text, exact size, well-formed Unicode."""
    refusal = screen_body(payload, allowed_keys=TURN_KEYS)
    if refusal is not None:
        return refusal
    if payload.get("contentType", "text") not in _CONTENT_TYPES:
        # Speech, attachments and raw artifacts are bounded and checked by their own adapter;
        # none of them may enter as a turn body.
        return Refusal(422, "invalid_request_shape", "the content type is not accepted here")
    text = payload.get("text")
    if not isinstance(text, str):
        return Refusal(422, "invalid_request_shape", "the message text must be a string")
    if not is_well_formed(text):
        return Refusal(422, "malformed_unicode", "the message could not be read")
    if text.strip() == "":
        return Refusal(422, "empty_text", "a message is required")
    if utf16_length(text) > MAX_BODY_CODE_UNITS:
        return Refusal(422, "body_too_large", "the message is too long")
    company_id = payload.get("companyId")
    if not isinstance(company_id, str) or not UUID_PATTERN.match(company_id):
        return Refusal(422, "invalid_request_shape", "the tenant scope is not valid")
    return None


def screen_held_reply(payload: Any) -> Refusal | None:
    """Check one held-turn view's exact shape before anything in it is read.

    Every field is required and nothing else may be present: a view is not a document to be
    patched, and an unexpected key is how a caller would smuggle a raw case, a handoff or a
    credential into the model's context. The refusals name a bounded code and never repeat the
    submitted value.
    """
    refusal = screen_body(payload, allowed_keys=HELD_REPLY_KEYS)
    if refusal is not None:
        return refusal
    if set(payload) != HELD_REPLY_KEYS:
        # A missing field is refused rather than defaulted: the projection is decided by the caller
        # that proved the rows, so an absent summary is its explicit null and never this service's.
        return Refusal(422, "invalid_request_shape", "the held turn view is not complete")
    for field in (
        "contractVersion",
        "companyId",
        "channel",
        "caseId",
        "conversationId",
        "messageId",
        "requestedAt",
    ):
        if not isinstance(payload.get(field), str):
            return Refusal(422, "invalid_request_shape", "the held turn view is not complete")
    if payload.get("channel") != HELD_REPLY_CHANNEL:
        return Refusal(422, "invalid_request_shape", "the channel is not served here")
    for field in ("companyId", "caseId", "conversationId", "messageId"):
        if not UUID_PATTERN.match(payload[field]):
            return Refusal(422, "invalid_request_shape", "the held turn view is not complete")
    summary = payload["requestSummary"]
    if summary is not None:
        if not isinstance(summary, str):
            return Refusal(422, "invalid_request_shape", "the held turn view is not complete")
        if not is_well_formed(summary):
            return Refusal(422, "malformed_unicode", "the request summary could not be read")
        if utf16_length(summary) > MAX_SUMMARY_CODE_UNITS:
            return Refusal(422, "body_too_large", "the request summary is too long")
    text = payload["text"]
    if not isinstance(text, str):
        return Refusal(422, "invalid_request_shape", "the message text must be a string")
    if not is_well_formed(text):
        return Refusal(422, "malformed_unicode", "the message could not be read")
    if text.strip() == "":
        return Refusal(422, "empty_text", "a message is required")
    if utf16_length(text) > MAX_BODY_CODE_UNITS:
        return Refusal(422, "body_too_large", "the message is too long")
    return None


_TURN_PATH = re.compile(r"^/v1/turns$")
_TURN_ITEM_PATH = re.compile(r"^/v1/turns/[^/]+$")
_RESULTS_PATH = re.compile(r"^/v1/turns/[^/]+/results$")
_HELD_REPLY_PATH = re.compile(r"^/v1/held-replies$")

# The read-only readiness answer of the same fixture. It is a `GET` on a different path, so it
# shares `held_reply`'s stage without sharing its signature: the method and the path are signed,
# so a draft's binding can never be presented as this read, or this read as a draft.
_HELD_REPLY_READINESS_PATH = re.compile(r"^/v1/held-replies/readiness$")


def request_stage(method: str, path: str) -> str | None:
    """The logical stage a route performs, or `None` when this service has no such route.

    The stage is part of the signed message, so a signature issued for one operation cannot be
    presented on another. Both runtimes name the same five stages: `turn`, `turn_read`,
    `results`, `results_read` and `held_reply`.
    """
    verb = method.upper()
    if verb == "POST":
        if _TURN_PATH.match(path):
            return STAGE_TURN
        if _RESULTS_PATH.match(path):
            return STAGE_RESULTS
        if _HELD_REPLY_PATH.match(path):
            return STAGE_HELD_REPLY
        return None
    if verb == "GET":
        if _RESULTS_PATH.match(path):
            return STAGE_RESULTS_READ
        if _TURN_ITEM_PATH.match(path):
            return STAGE_TURN_READ
        if _HELD_REPLY_READINESS_PATH.match(path):
            # The readiness read of the held-reply fixture: same stage name, its own signed method
            # and path, and a bodiless request.
            return STAGE_HELD_REPLY
    return None


def scope_matches(payload: Mapping[str, Any], binding: RequestBinding) -> bool:
    """The signed tenant must be the tenant of the body, when the body names one at all."""
    if binding.company_id is None:
        return True
    company_id = payload.get("companyId")
    if company_id is None:
        return False
    return isinstance(company_id, str) and company_id.lower() == binding.company_id


def request_scope(payload: Mapping[str, Any], binding: RequestBinding) -> str | None:
    """The company every read and write of this call is scoped to.

    A signed binding decides it outright. Only the explicitly injected local test mode has to
    read the body, and there the value is used for cache partitioning, never as authorization.
    """
    if binding.company_id is not None:
        return binding.company_id
    company_id = payload.get("companyId")
    if isinstance(company_id, str) and UUID_PATTERN.match(company_id):
        return company_id.lower()
    return None


def project_structured(value: Any) -> Any:
    """Drop raw artifacts and credential-shaped keys from structured context.

    The composition root already sends a filtered projection; this is the receiving side of the
    same rule, so a direct caller cannot put a payload, an audio blob or a card number into the
    model's context by adding a key. Dropped values are not recorded, logged or returned.
    """
    if isinstance(value, list):
        return [project_structured(item) for item in value]
    if isinstance(value, Mapping):
        projected: dict[str, Any] = {}
        for key, child in value.items():
            if not isinstance(key, str):
                continue
            if key.lower() in ARTIFACT_KEYS or SECRET_KEY_PATTERN.match(key):
                continue
            projected[key] = project_structured(child)
        return projected
    return value


def project_turn(payload: Mapping[str, Any]) -> dict[str, Any]:
    """The typed projection of a screened turn the service is allowed to see."""
    projected: dict[str, Any] = {}
    for key, value in payload.items():
        if key not in TURN_KEYS:
            continue
        if key in {"actor", "case", "verification", "proposal", "handoff", "live", "sender"}:
            projected[key] = project_structured(value)
        elif key == "operations":
            projected[key] = project_structured(value)
        else:
            projected[key] = value
    return projected


def project_results(payload: Mapping[str, Any]) -> dict[str, Any]:
    return {
        key: project_structured(value)
        for key, value in payload.items()
        if key in RESULTS_KEYS
    }


def project_held_reply(payload: Mapping[str, Any]) -> dict[str, Any]:
    """The typed projection of a screened held-turn view: exactly its own primitives.

    Nothing is nested, so nothing needs filtering: the keys are the allowlist and every value is
    a string or the explicit null of an omitted summary.
    """
    return {key: payload[key] for key in HELD_REPLY_KEYS if key in payload}


def issued_at_now(now: datetime | None = None) -> str:
    """The canonical `issuedAt` string both runtimes sign."""
    moment = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"


def skew_seconds_left(issued_at: str, now: datetime | None = None) -> int | None:
    issued = parse_issued_at(issued_at)
    if issued is None:
        return None
    moment = now or datetime.now(timezone.utc)
    return int(MAX_CLOCK_SKEW_SECONDS - abs((moment - issued).total_seconds()))


def is_expired(issued_at: str, now: datetime | None = None) -> bool:
    issued = parse_issued_at(issued_at)
    if issued is None:
        return True
    moment = now or datetime.now(timezone.utc)
    return abs((moment - issued).total_seconds()) > MAX_CLOCK_SKEW_SECONDS


__all__ = [
    "ARTIFACT_KEYS",
    "HEADER_COMPANY",
    "HEADER_ISSUED_AT",
    "HEADER_REQUEST_ID",
    "HEADER_SIGNATURE",
    "HELD_REPLY_CHANNEL",
    "HELD_REPLY_KEYS",
    "KEY_DOMAIN",
    "MAX_BODY_CODE_UNITS",
    "MAX_CLOCK_SKEW_SECONDS",
    "MAX_SUMMARY_CODE_UNITS",
    "MESSAGE_DOMAIN",
    "Refusal",
    "RequestBinding",
    "RESULTS_KEYS",
    "SIGNATURE_VERSION",
    "STAGES",
    "STAGE_HELD_REPLY",
    "STAGE_RESULTS",
    "STAGE_RESULTS_READ",
    "STAGE_TURN",
    "STAGE_TURN_READ",
    "TURN_KEYS",
    "authenticate",
    "body_digest",
    "derive_signing_key",
    "is_expired",
    "is_well_formed",
    "issued_at_now",
    "project_held_reply",
    "project_results",
    "project_structured",
    "project_turn",
    "request_scope",
    "request_stage",
    "screen_body",
    "screen_held_reply",
    "screen_turn",
    "scope_matches",
    "sign_request",
    "signing_message",
    "skew_seconds_left",
    "utf16_length",
]
