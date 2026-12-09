"""FastAPI entry point for the teekirol concierge conversation service.

Endpoints for integration (assignment J):

    GET  /health                          liveness, unchanged
    GET  /v1/contracts                    contract runtime status and version
    POST /v1/turns                        one conversation turn: ask, offer, propose, confirm
    GET  /v1/turns/{turnId}               the result stored for that turn
    POST /v1/turns/{turnId}/results       verified read or execution results -> customer reply
    GET  /v1/turns/{turnId}/results       results and replies recorded for that turn

The service holds no credentials and performs no writes. A write is executed by
`apps/api` through execution (assignment E); this service records the customer's
confirmation and phrases the reply from the result E reports.
"""

from __future__ import annotations

from typing import Any

from fastapi import FastAPI, HTTPException, Request

from .config import Settings, load_settings
from .contracts import (
    ContractRuntime,
    ContractUnavailable,
    ContractViolation,
    load_runtime,
)
from .models import ResultsSubmission, TurnRequest, TurnResult
from .provider import ProviderUnavailable
from .results import ResultError
from .service import ConversationService


def create_app(
    *,
    runtime: ContractRuntime | None = None,
    service: ConversationService | None = None,
    settings: Settings | None = None,
) -> FastAPI:
    resolved_settings = settings or load_settings()
    app = FastAPI(title="teekirol AI service", version="1.0")
    app.state.settings = resolved_settings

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
    async def require_service_token(request: Request, call_next):
        """Reject a caller without the configured service token.

        The turn endpoint accepts authorised case context, so it is not a public API. When
        `TEEKIROL_AI_SERVICE_TOKEN` is configured, only a matching bearer token reaches
        `/v1/*`; `/health` stays open for liveness. The composition root (J) sends it. The
        pilot also binds this process to loopback.
        """
        token = resolved_settings.service_token
        path = request.url.path
        if token and path.startswith("/v1/"):
            header = request.headers.get("authorization", "")
            if not header.startswith("Bearer ") or header[7:] != token:
                from fastapi.responses import JSONResponse

                return JSONResponse(
                    status_code=401,
                    content={"detail": {"code": "unauthenticated", "detail": "a service token is required"}},
                )
        return await call_next(request)

    @app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/v1/contracts")
    def contracts() -> dict[str, Any]:
        if app.state.runtime is None:
            return {
                "status": "unavailable",
                "detail": app.state.contracts_detail,
                "endpoints": ["/health"],
            }
        described = app.state.runtime.describe()
        described["provider"] = resolved_settings.provider
        return described

    @app.post("/v1/turns", status_code=201, response_model=TurnResult)
    def create_turn(request: TurnRequest) -> TurnResult:
        service_instance = _service(app)
        try:
            return service_instance.create_turn(request)
        except ContractViolation as error:
            raise _contract_error(error) from error
        except ProviderUnavailable as error:
            raise HTTPException(
                status_code=400, detail={"code": "provider_unavailable", "detail": str(error)}
            ) from error

    @app.get("/v1/turns/{turn_id}", response_model=TurnResult)
    def get_turn(turn_id: str) -> TurnResult:
        service_instance = _service(app)
        try:
            return service_instance.get_turn(turn_id).result
        except KeyError as error:
            raise _not_found(turn_id) from error

    @app.post("/v1/turns/{turn_id}/results", response_model=TurnResult)
    def submit_results(turn_id: str, submission: ResultsSubmission) -> TurnResult:
        service_instance = _service(app)
        try:
            return service_instance.submit_results(turn_id, submission)
        except KeyError as error:
            raise _not_found(turn_id) from error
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

    @app.get("/v1/turns/{turn_id}/results")
    def list_results(turn_id: str) -> dict[str, Any]:
        service_instance = _service(app)
        try:
            stored = service_instance.get_turn(turn_id)
        except KeyError as error:
            raise _not_found(turn_id) from error
        return {
            "turnId": stored.turn_id,
            "caseId": stored.case_id,
            "outcomes": stored.outcomes,
            "replies": stored.replies,
        }

    return app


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


def _not_found(turn_id: str) -> HTTPException:
    return HTTPException(
        status_code=404,
        detail={"code": "turn_not_found", "detail": f"no turn {turn_id!r} is stored"},
    )


app = create_app()
