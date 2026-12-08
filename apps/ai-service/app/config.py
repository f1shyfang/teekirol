"""Service settings.

Everything here is optional and read from the environment, so the service starts with no
credentials and no network. `TEEKIROL_SHARED_TYPES_DIR` points at the contract package when
it is not in the usual place (for example inside a container that only copies this app).
"""

from __future__ import annotations

import os
from dataclasses import dataclass

SHARED_TYPES_ENV_VAR = "TEEKIROL_SHARED_TYPES_DIR"
PROVIDER_ENV_VAR = "TEEKIROL_AI_PROVIDER"
MAX_READ_AGE_ENV_VAR = "TEEKIROL_AI_MAX_READ_AGE_SECONDS"
COMPANY_ENV_VAR = "TEEKIROL_AI_COMPANY_ID"
SERVICE_TOKEN_ENV_VAR = "TEEKIROL_AI_SERVICE_TOKEN"
DEFAULT_MAX_READ_AGE_SECONDS = 600


@dataclass(frozen=True)
class Settings:
    shared_types_dir: str | None = None
    provider: str = "deterministic"
    max_read_age_seconds: int = DEFAULT_MAX_READ_AGE_SECONDS
    company_id: str | None = None
    # When set, every /v1/* call must present it as a bearer token. /health stays open.
    service_token: str | None = None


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
    )
