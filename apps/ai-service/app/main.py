"""FastAPI entry point for the teekirol concierge conversation service.

Endpoints for integration (assignment J):

    GET  /health                          liveness, unchanged
    GET  /v1/contracts                    contract runtime status and version
    POST /v1/turns                        one conversation turn: ask, offer, propose, confirm
    GET  /v1/turns/{turnId}               the result stored for that turn
    POST /v1/turns/{turnId}/results       verified read or execution results -> customer reply
    GET  /v1/turns/{turnId}/results       results and replies recorded for that turn
    POST /v1/held-replies                 one closed held-turn view -> one typed reply draft
    GET  /v1/held-replies/readiness       fixed status of the held-reply fixture

The held-reply handler is read-only, answers from the deterministic provider only and exists only
when `TEEKIROL_AI_HELD_REPLY_FIXTURE` opted this process in. It accepts no actor, case, proposal,
operation, handoff or booking fact and records nothing, so it is not a turn and never becomes one.
Its readiness route answers the same conditions as a fixed status object: it proves a caller holds
this process's own signing material before it is relied on, drafts nothing and reads no model,
input, case or turn.

Every `/v1/*` call is checked at this boundary before the service sees it (`app.boundary`):

- the tenant comes from a short-lived signature over the exact method, path, tenant, request id,
  logical stage, issue time and body bytes, so no field in a body can select a company and no
  header can be rewritten under a signature that did not cover it;
- the body is screened for shape, mandatory content and the UTF-16 size ceiling, and only a
  typed projection of allowlisted facts is passed on;
- generated text is screened before it is cached or returned (`app.candidates`);
- turn and case state is indexed by company as well as id, so an id from one tenant cannot read
  another tenant's state.

The service holds no credentials of its own and performs no writes. A write is executed by
`apps/api` through execution (assignment E); this service records the customer's
confirmation and phrases the reply from the result E reports.

Refusals are content-free. A validation failure names the field that failed and a bounded code;
it never repeats the submitted value, including through a library's own error rendering.
"""

from __future__ import annotations

import json
from typing import Any, Mapping

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from . import boundary, held_reply
from .config import Settings, load_settings
from .contracts import (
    ContractRuntime,
    ContractUnavailable,
    ContractViolation,
    load_runtime,
)
from .models import HeldReplyRequest, HeldReplyResult, ResultsSubmission, TurnRequest, TurnResult
from .provider import DeterministicIntentProvider, ModelProvider, ProviderUnavailable
from .results import ResultError
from .service import ConversationService

# An oversized envelope is refused while reading, before it is parsed or signed.
MAX_REQUEST_BYTES = 524_288


def create_app(
    *,
    runtime: ContractRuntime | None = None,
    service: ConversationService | None = None,
    settings: Settings | None = None,
) -> FastAPI:
    resolved_settings = settings or load_settings()
    app = FastAPI(title="teekirol AI service", version="1.0")
    app.state.settings = resolved_settings
    secret = resolved_settings.boundary_secret()
    # A key is derived once per process. It is never logged, returned or stored.
    app.state.boundary_key = boundary.derive_signing_key(secret) if secret is not None else None

    contract_detail = "the contract runtime was supplied by the caller"
    if service is not None:
        app.state.service = service
        app.state.runtime = service.runtime
    elif runtime is not None:
        app.state.runtime = runtime
        app.state.service = _service_for(runtime, resolved_settings)
    else:
        try:
            loaded = load_runtime(resolved_settings.shared_types_dir)
        except ContractUnavailable as error:
            app.state.runtime = None
            app.state.service = None
            contract_detail = str(error)
        else:
            app.state.runtime = loaded
            app.state.service = _service_for(loaded, resolved_settings)
    app.state.contracts_detail = contract_detail

    @app.middleware("http")
    async def require_bound_scope(request: Request, call_next):
        """Authenticate the call before anything in its body is trusted.

        The bearer token, when configured, is the first check. The second is the request
        binding, which is what actually names a tenant and pins the exact bytes, request id and
        logical stage. `/health` stays open and `/v1/contracts` reports runtime status only.
        Every other `/v1/*` call is refused when this service has no request-binding
        credential: an unconfigured listener accepts nothing. The one exception is an app a test
        built with `Settings(allow_unauthenticated_local=True)`, which is never a normal start.
        """
        path = request.url.path
        if not path.startswith("/v1/"):
            return await call_next(request)

        # A compressed body cannot be measured or signed as received, so it is refused before
        # anything is read rather than decompressed into an unbounded buffer.
        encoding = request.headers.get("content-encoding", "identity").strip().lower()
        if encoding not in ("", "identity"):
            return _refusal(
                boundary.Refusal(415, "unsupported_encoding", "the request encoding is not supported")
            )
        declared = request.headers.get("content-length", "").strip()
        if declared.isdigit() and int(declared) > MAX_REQUEST_BYTES:
            return _refusal(
                boundary.Refusal(413, "callback_envelope_too_large", "the request is too large")
            )

        token = resolved_settings.service_token
        if token:
            header = request.headers.get("authorization", "")
            if not header.startswith("Bearer ") or header[7:] != token:
                return _refusal(boundary.Refusal(401, "unauthenticated", "a service token is required"))

        if path == "/v1/contracts":
            # Runtime status only: no tenant data and no body, so the bearer token above is the
            # whole check, exactly as before. It never names a company it did not authenticate.
            request.state.binding = boundary.RequestBinding(
                company_id=None, request_id="", issued_at="", signed=False
            )
            return await call_next(request)

        stage = boundary.request_stage(request.method, path)
        if stage is None:
            return _refusal(boundary.Refusal(401, "unauthenticated", "a signed tenant scope is required"))

        body = await _bound_body(request)
        if isinstance(body, boundary.Refusal):
            return _refusal(body)
        binding, refusal = boundary.authenticate(
            request.headers,
            method=request.method,
            path=path,
            stage=stage,
            body=body,
            key=app.state.boundary_key,
            allow_unsigned=resolved_settings.allow_unauthenticated_local,
        )
        if refusal is not None or binding is None:
            return _refusal(refusal or boundary.Refusal(401, "unauthenticated", "the request is not signed"))
        request.state.binding = binding
        # The body was read and measured here; the handler reads the same bytes rather than the
        # stream this middleware already consumed.
        request._body = body  # type: ignore[attr-defined]
        return await call_next(request)

    @app.exception_handler(RequestValidationError)
    async def refuse_invalid_shape(_: Request, error: RequestValidationError) -> JSONResponse:
        """A validation failure names the field, never the value.

        The library's default rendering includes the rejected input and its context, which
        would echo whatever the caller sent into a response body and into a log line.
        """
        fields = sorted(
            {
                ".".join(str(part) for part in entry.get("loc", ()) if str(part) != "body")
                for entry in error.errors()
            }
        )
        return JSONResponse(
            status_code=422,
            content={
                "detail": {
                    "code": "invalid_request_shape",
                    "detail": "the request shape is not supported",
                    "fields": [field for field in fields if field],
                }
            },
        )

    @app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/v1/contracts")
    def contracts(request: Request) -> dict[str, Any]:
        if app.state.runtime is None:
            return {
                "status": "unavailable",
                "detail": app.state.contracts_detail,
                "endpoints": ["/health"],
            }
        described = app.state.runtime.describe()
        described["provider"] = resolved_settings.provider
        described["requestBinding"] = (
            "signed" if app.state.boundary_key is not None else "unauthenticated_local"
        )
        described["companyId"] = _binding(request).company_id
        return described

    @app.post("/v1/turns", status_code=201, response_model=TurnResult)
    async def create_turn(request: Request) -> TurnResult:
        service_instance = _service(app)
        binding = _binding(request)
        payload = await _json_body(request)
        refusal = boundary.screen_turn(payload)
        if refusal is not None:
            raise HTTPException(status_code=refusal.status, detail=_detail(refusal))
        if not boundary.scope_matches(payload, binding):
            # The signature names the tenant. A body that names a different one is refused
            # rather than re-scoped, so no field can select another company's state.
            raise HTTPException(
                status_code=422,
                detail={"code": "invalid_request_shape", "detail": "the tenant scope does not match"},
            )
        turn = _parse_turn(payload)
        try:
            return service_instance.create_turn(turn)
        except ContractViolation as error:
            raise _contract_error(error) from error
        except ProviderUnavailable as error:
            raise HTTPException(
                status_code=400, detail={"code": "provider_unavailable", "detail": str(error)}
            ) from error

    @app.get("/v1/turns/{turn_id}", response_model=TurnResult)
    def get_turn(turn_id: str, request: Request) -> TurnResult:
        service_instance = _service(app)
        company_id = _scope(request)
        try:
            return service_instance.get_turn(company_id, turn_id).result
        except KeyError as error:
            raise _not_found() from error

    @app.post("/v1/turns/{turn_id}/results", response_model=TurnResult)
    async def submit_results(turn_id: str, request: Request) -> TurnResult:
        service_instance = _service(app)
        binding = _binding(request)
        company_id = _scope(request)
        payload = await _json_body(request)
        refusal = boundary.screen_body(payload, allowed_keys=boundary.RESULTS_KEYS)
        if refusal is not None:
            raise HTTPException(status_code=refusal.status, detail=_detail(refusal))
        if binding.company_id is not None and not boundary.scope_matches(payload, binding):
            raise HTTPException(
                status_code=422,
                detail={"code": "invalid_request_shape", "detail": "the tenant scope does not match"},
            )
        submission = _parse_results(boundary.project_results(payload))
        try:
            return service_instance.submit_results(company_id, turn_id, submission)
        except KeyError as error:
            raise _not_found() from error
        except ContractViolation as error:
            raise _contract_error(error) from error
        except ResultError as error:
            raise HTTPException(
                status_code=422,
                detail={"code": error.code, "detail": error.detail},
            ) from error
        except ProviderUnavailable as error:
            raise HTTPException(
                status_code=400, detail={"code": "provider_unavailable", "detail": str(error)}
            ) from error

    @app.post("/v1/held-replies", response_model=HeldReplyResult)
    async def draft_held_reply(request: Request) -> HeldReplyResult:
        """Draft one held turn's reply from its closed view: read-only, fixture-only, deterministic.

        The signature names the tenant and the body may only repeat it, so a view is never read
        outside the scope it was signed for. Nothing is stored, no turn exists for this call and
        nothing is dispatched: the caller keeps the authority, the hold and the revision checks
        that decide whether a draft may ever be published.
        """
        binding = _binding(request)
        if not resolved_settings.held_reply_fixture:
            # Dark by default. An ordinary start of this service has no such route, so a held turn
            # is never drafted unless a caller explicitly opted this process into the fixture.
            raise HTTPException(
                status_code=404,
                detail={"code": "held_reply_unavailable", "detail": "no held reply is served here"},
            )
        if not binding.signed:
            # A held turn is drafted only under a signed tenant scope. The keyless local mode a test
            # can inject for the message paths deliberately does not reach this route: a view carries
            # customer text whose publication is decided under one tenant's revision, and an unsigned
            # call cannot name that tenant.
            raise HTTPException(
                status_code=401,
                detail={"code": "unauthenticated", "detail": "a signed tenant scope is required"},
            )
        provider = _deterministic_provider(resolved_settings)
        payload = await _json_body(request)
        refusal = boundary.screen_held_reply(payload)
        if refusal is not None:
            raise HTTPException(status_code=refusal.status, detail=_detail(refusal))
        if (
            resolved_settings.company_id is not None
            and payload.get("companyId") != resolved_settings.company_id
        ):
            # The fixture setting that binds this process to one company is enforced here too: a
            # configured company is never re-scoped by the body, even under a signed scope.
            raise HTTPException(
                status_code=422,
                detail={"code": "invalid_request_shape", "detail": "the tenant scope does not match"},
            )
        if not boundary.scope_matches(payload, binding):
            # The signature names the tenant; a view for another company is refused rather than
            # re-scoped, exactly as a turn body is.
            raise HTTPException(
                status_code=422,
                detail={"code": "invalid_request_shape", "detail": "the tenant scope does not match"},
            )
        view = _validate(HeldReplyRequest, boundary.project_held_reply(payload))
        return held_reply.draft(view, provider)

    @app.get("/v1/held-replies/readiness")
    def held_reply_readiness(request: Request) -> dict[str, str]:
        """Answer, in a fixed status object, that this process can serve a held reply.

        The boundary has already authenticated the call, so this answer is reachable only with a
        signature over this exact method, this exact path, this tenant and the empty body: a caller
        that reads `ok` therefore holds the same signing material this process derives, which is what
        a deployment gate can rely on. It is not a proof of signed *mode* — an assistant merely
        reporting that requests must be signed answers no such thing here.

        The four conditions are the four the draft route enforces: the explicit fixture opt-in, a
        signed tenant scope, the deterministic provider and, when this process is bound to one
        company, exactly that company. Nothing else happens: no model is built for a response, no
        body is read, no view, case or turn is touched and nothing is recorded, so a readiness read
        costs the service nothing it could later be asked to publish.
        """
        binding = _binding(request)
        if not resolved_settings.held_reply_fixture:
            # Dark by default, exactly as the draft route is: an ordinary start has no such answer.
            raise HTTPException(
                status_code=404,
                detail={"code": "held_reply_unavailable", "detail": "no held reply is served here"},
            )
        if not binding.signed:
            # The keyless local mode a test can inject does not reach this route: a tenant that
            # cannot be authenticated cannot be attested as this fixture's company either.
            raise HTTPException(
                status_code=401,
                detail={"code": "unauthenticated", "detail": "a signed tenant scope is required"},
            )
        # The configured provider is judged by its name, before any provider is constructed: a
        # process configured for another one cannot serve a held reply, and a status read builds
        # nothing at all.
        provider_refusal = _provider_refusal(resolved_settings)
        if provider_refusal is not None:
            raise provider_refusal
        configured_company = (resolved_settings.company_id or "").strip().lower() or None
        if configured_company is not None and binding.company_id != configured_company:
            # The signature names the tenant and the fixture names the company it serves. Two
            # different companies are a deployment that would draft for a scope it was not bound to,
            # so this read refuses rather than re-scoping either side.
            raise HTTPException(
                status_code=403,
                detail={
                    "code": "tenant_scope_mismatch",
                    "detail": "the signed tenant is not the company this fixture serves",
                },
            )
        return {
            "status": "ok",
            "provider": DeterministicIntentProvider.name,
            "requestBinding": "signed",
            "heldReply": "fixture",
        }

    @app.get("/v1/turns/{turn_id}/results")
    def list_results(turn_id: str, request: Request) -> dict[str, Any]:
        service_instance = _service(app)
        company_id = _scope(request)
        try:
            stored = service_instance.get_turn(company_id, turn_id)
        except KeyError as error:
            raise _not_found() from error
        return {
            "turnId": stored.turn_id,
            "caseId": stored.case_id,
            "outcomes": stored.outcomes,
            "replies": stored.replies,
        }

    return app


def _binding(request: Request) -> boundary.RequestBinding:
    binding = getattr(request.state, "binding", None)
    if binding is None:
        # The middleware always sets this for /v1/*, so a missing binding means the route was
        # reached without being authenticated.
        raise HTTPException(
            status_code=401,
            detail={"code": "unauthenticated", "detail": "a signed tenant scope is required"},
        )
    return binding


def _scope(request: Request) -> str | None:
    """The company a read is scoped to.

    A signed binding decides it outright, so a `GET` for another company's turn id is simply not
    found. Only the explicitly injected local test mode has no authenticated tenant, and there
    the store answers only for an id it holds exactly once.
    """
    return _binding(request).company_id


async def _bound_body(request: Request) -> bytes | boundary.Refusal:
    """Read the body without buffering more than this service accepts.

    The ceiling is applied to the stream as it arrives, so an oversized envelope is refused
    before it is held, parsed or signed rather than after. The refusal is content-free.
    """
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > MAX_REQUEST_BYTES:
            return boundary.Refusal(413, "callback_envelope_too_large", "the request is too large")
        chunks.append(chunk)
    return b"".join(chunks)


async def _json_body(request: Request) -> Mapping[str, Any]:
    raw = await request.body()
    if len(raw) > MAX_REQUEST_BYTES:
        raise HTTPException(
            status_code=413,
            detail={"code": "callback_envelope_too_large", "detail": "the request is too large"},
        )
    try:
        parsed = json.loads(raw or b"null")
    except (ValueError, UnicodeDecodeError) as error:
        raise HTTPException(
            status_code=422,
            detail={"code": "invalid_request_shape", "detail": "the request body is not JSON"},
        ) from error
    if not isinstance(parsed, Mapping):
        raise HTTPException(
            status_code=422,
            detail={"code": "invalid_request_shape", "detail": "the request body must be an object"},
        )
    return parsed


def _provider_refusal(settings: Settings) -> HTTPException | None:
    """The one provider this read-only surface may use, judged by its configured name alone.

    A held reply is phrased locally from a view, so anything but the local deterministic provider is
    refused rather than called: this surface has no credentials, no network and no booking facts. The
    configured name is judged *before* a provider is built, so no other factory — a hosted one in
    particular — is ever initialised for a request that will be refused, and a refusal cannot be
    shaped by what that factory would have done.
    """
    configured = (settings.provider or "").strip().lower()
    if configured != DeterministicIntentProvider.name:
        return HTTPException(
            status_code=400,
            detail={
                "code": "provider_unavailable",
                "detail": "the held reply is drafted by the local deterministic provider only",
            },
        )
    return None


def _deterministic_provider(settings: Settings) -> ModelProvider:
    """The verified local provider, built directly from the name that was checked."""
    refusal = _provider_refusal(settings)
    if refusal is not None:
        raise refusal
    # The local provider holds no credential and reads nothing: it is built directly from the
    # verified name rather than through a registry that could resolve another provider.
    return DeterministicIntentProvider()


def _parse_turn(payload: Mapping[str, Any]) -> TurnRequest:
    return _validate(TurnRequest, boundary.project_turn(payload))


def _parse_results(payload: Mapping[str, Any]) -> ResultsSubmission:
    return _validate(ResultsSubmission, payload)


def _validate(model: Any, payload: Mapping[str, Any]) -> Any:
    """Validate a projected payload, reporting field paths only.

    The library's exception carries the rejected input; it never leaves this function.
    """
    from pydantic import ValidationError

    try:
        return model.model_validate(dict(payload))
    except ValidationError as error:
        fields = sorted(
            {
                ".".join(str(part) for part in entry.get("loc", ()))
                for entry in error.errors()
                if entry.get("loc")
            }
        )
        raise HTTPException(
            status_code=422,
            detail={
                "code": "invalid_request_shape",
                "detail": "the request shape is not supported",
                "fields": fields,
            },
        ) from None


def _detail(refusal: boundary.Refusal) -> dict[str, Any]:
    return {"code": refusal.code, "detail": refusal.detail}


def _refusal(refusal: boundary.Refusal) -> JSONResponse:
    return JSONResponse(status_code=refusal.status, content={"detail": _detail(refusal)})


def _service_for(runtime: ContractRuntime, settings: Settings) -> ConversationService:
    return ConversationService(
        runtime,
        max_read_age_seconds=settings.max_read_age_seconds,
        company_id=settings.company_id,
    )


def _service(app: FastAPI) -> ConversationService:
    service_instance = getattr(app.state, "service", None)
    if service_instance is None:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "contract_runtime_unavailable",
                "detail": app.state.contracts_detail,
            },
        )
    return service_instance


def _contract_error(error: ContractViolation) -> HTTPException:
    return HTTPException(
        status_code=422,
        detail={"code": "contract_violation", "schema": error.schema, "errors": error.errors},
    )


def _not_found() -> HTTPException:
    """A turn that is not in this company is not found; the id is never echoed."""
    return HTTPException(
        status_code=404,
        detail={"code": "turn_not_found", "detail": "no turn is stored for this scope"},
    )


app = create_app()
