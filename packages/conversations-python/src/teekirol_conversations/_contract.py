"""Private access to the packaged authoritative OpenAPI artifact.

The artifact is stored once per built distribution as package data at
``teekirol_conversations/openapi/v1.yaml``. It is copied byte for byte from the
authoritative contract path by ``tools/build_dist.py stage``; it is never tracked
inside this package, never downloaded at runtime and never hand-maintained.
"""

from __future__ import annotations

import hashlib
from importlib import resources
from importlib.resources.abc import Traversable

#: Package-relative path of the artifact inside this distribution.
CONTRACT_RESOURCE = "openapi/v1.yaml"

_PACKAGE = "teekirol_conversations"


def contract_path() -> Traversable:
    """Return the traversable handle of the packaged artifact."""
    return resources.files(_PACKAGE).joinpath(CONTRACT_RESOURCE)


def contract_bytes() -> bytes:
    """Return the exact packaged artifact bytes."""
    return contract_path().read_bytes()


def contract_sha256() -> str:
    """Return the lowercase hex SHA-256 of the exact packaged artifact bytes."""
    return hashlib.sha256(contract_bytes()).hexdigest()
