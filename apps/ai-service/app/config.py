"""Service settings.

Everything here is optional and read from the environment, so the service starts with no
credentials and no network. `TEEKIROL_SHARED_TYPES_DIR` points at the contract package when
it is not in the usual place (for example inside a container that only copies this app).

`TEEKIROL_AI_SERVICE_TOKEN` is the bearer credential the composition root sends.
`TEEKIROL_AI_SERVICE_KEY` is a separately named synthetic setting used only to sign request
bindings. When it is absent the request-binding key is derived, with domain separation, from the
fixture-only service token, so the local pilot gets a keyed binding without a second credential.
When neither is set the service has no request-binding credential and every `/v1/*` call is
refused: "not configured" is never "not checked".

`allow_unauthenticated_local` is not read from the environment. It is set only by a test that
constructs `Settings` explicitly, so the keyless message path cannot be reached through a normal
start of this service.

`TEEKIROL_AI_HELD_REPLY_FIXTURE` is the explicit fixture opt-in of the read-only held-reply
handler. Unset, that handler answers as if it did not exist; the message endpoints are unaffected
either way.
"""

from __future__ import annotations

import os
from dataclasses import dataclass

SHARED_TYPES_ENV_VAR = "TEEKIROL_SHARED_TYPES_DIR"
PROVIDER_ENV_VAR = "TEEKIROL_AI_PROVIDER"
MAX_READ_AGE_ENV_VAR = "TEEKIROL_AI_MAX_READ_AGE_SECONDS"
COMPANY_ENV_VAR = "TEEKIROL_AI_COMPANY_ID"
SERVICE_TOKEN_ENV_VAR = "TEEKIROL_AI_SERVICE_TOKEN"
SERVICE_KEY_ENV_VAR = "TEEKIROL_AI_SERVICE_KEY"
HELD_REPLY_ENV_VAR = "TEEKIROL_AI_HELD_REPLY_FIXTURE"
DEFAULT_MAX_READ_AGE_SECONDS = 600

# The shortest secret `app.boundary.derive_signing_key` will accept.
MIN_SECRET_LENGTH = 16


@dataclass(frozen=True)
class Settings:
    shared_types_dir: str | None = None
    provider: str = "deterministic"
    max_read_age_seconds: int = DEFAULT_MAX_READ_AGE_SECONDS
    company_id: str | None = None
    # When set, every /v1/* call must present it as a bearer token. /health stays open.
    service_token: str | None = None
    # When set, it is the request-binding secret; otherwise the token stands in for it.
    service_key: str | None = None
    # Explicit test injection only: an app built with this flag accepts unsigned message calls
    # and scopes them by the body's company. A normal start never sets it.
    allow_unauthenticated_local: bool = False
    # The explicit fixture opt-in of the read-only held-reply handler. Unset is the ordinary start:
    # the route answers as if it did not exist, so no held turn is drafted by accident and the
    # signed turn endpoints keep exactly the surface they had.
    held_reply_fixture: bool = False

    def boundary_secret(self) -> str | None:
        """The secret the request binding is derived from, or `None` in keyless local mode."""
        for candidate in (self.service_key, self.service_token):
            if candidate is None:
                continue
            trimmed = candidate.strip()
            if len(trimmed) >= MIN_SECRET_LENGTH:
                return trimmed
        return None


def _flag(raw: str | None) -> bool:
    return (raw or "").strip().lower() in {"1", "true", "yes", "on"}


def load_settings() -> Settings:
    raw_age = os.environ.get(MAX_READ_AGE_ENV_VAR, "").strip()
    try:
        max_read_age = int(raw_age) if raw_age else DEFAULT_MAX_READ_AGE_SECONDS
    except ValueError:
        max_read_age = DEFAULT_MAX_READ_AGE_SECONDS
    return Settings(
        shared_types_dir=os.environ.get(SHARED_TYPES_ENV_VAR) or None,
        provider=os.environ.get(PROVIDER_ENV_VAR, "deterministic").strip() or "deterministic",
        max_read_age_seconds=max_read_age if max_read_age > 0 else DEFAULT_MAX_READ_AGE_SECONDS,
        company_id=os.environ.get(COMPANY_ENV_VAR) or None,
        service_token=os.environ.get(SERVICE_TOKEN_ENV_VAR) or None,
        service_key=os.environ.get(SERVICE_KEY_ENV_VAR) or None,
        held_reply_fixture=_flag(os.environ.get(HELD_REPLY_ENV_VAR)),
    )
