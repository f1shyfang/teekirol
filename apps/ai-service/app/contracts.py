"""Bridge to the shared contracts in `packages/shared-types`.

The AI service does not define its own wire contract. It loads the Python runtime that
ships with `packages/shared-types/tools` and uses:

- `contracts.SchemaRegistry` for `schemas/v1` validation,
- `contracts.canonical_json` / `contracts.parameters_digest` for parameter digests,
- `contracts.find_forbidden_keys` for the verification-secret scan,
- `semantic.run_checks` for the cross-field rules the fixtures pin,
- `fixtures/v1` for the shared examples used by the tests.

Loading the package instead of copying its rules is what keeps the two runtimes honest:
a contract change in `packages/shared-types` reaches this service without a second edit.
The package is located through `TEEKIROL_SHARED_TYPES_DIR` or by walking up from this
file to the repository root.
"""

from __future__ import annotations

import json
import os
import sys
import threading
from collections.abc import Mapping
from pathlib import Path
from types import ModuleType
from typing import Any

CONTRACTS_ENV_VAR = "TEEKIROL_SHARED_TYPES_DIR"
_LOAD_LOCK = threading.Lock()
_CACHE: dict[Path, ContractRuntime] = {}


class ContractUnavailable(RuntimeError):
    """The shared contract package cannot be reached, so nothing may be promised."""


class ContractViolation(ValueError):
    """A document was produced or received that the shared contracts reject."""

    def __init__(self, schema: str, errors: list[str]) -> None:
        self.schema = schema
        self.errors = list(errors)
        super().__init__(f"{schema}: " + "; ".join(self.errors) or f"{schema}: invalid document")


def discover_shared_types_dir(explicit: str | Path | None = None) -> Path | None:
    """Find `packages/shared-types` without assuming a working directory."""
    candidates: list[Path] = []
    if explicit is not None:
        candidates.append(Path(explicit))
    from_env = os.environ.get(CONTRACTS_ENV_VAR)
    if from_env:
        candidates.append(Path(from_env))
    here = Path(__file__).resolve()
    candidates.extend(parent / "packages" / "shared-types" for parent in here.parents)
    for candidate in candidates:
        if (candidate / "tools" / "contracts.py").is_file() and (candidate / "schemas" / "v1").is_dir():
            return candidate.resolve()
    return None


def _import_shared_modules(root: Path) -> tuple[ModuleType, ModuleType]:
    tools = (root / "tools").resolve()
    if str(tools) not in sys.path:
        sys.path.insert(0, str(tools))
    import contracts as shared_contracts  # type: ignore[import-not-found]
    import semantic as shared_semantic  # type: ignore[import-not-found]

    for module in (shared_contracts, shared_semantic):
        module_file = Path(getattr(module, "__file__", "")).resolve()
        if module_file.parent != tools:
            raise ContractUnavailable(
                f"module {module.__name__} resolved to {module_file}, which is not in {tools}"
            )
    return shared_contracts, shared_semantic


class ContractRuntime:
    """The authoritative contract rules, bound to one `packages/shared-types` checkout."""

    def __init__(self, root: Path) -> None:
        self._root = root
        self._contracts: ModuleType | None = None
        self._semantic: ModuleType | None = None
        self._registry: Any = None
        self._manifest: dict[str, Any] | None = None

    @property
    def root(self) -> Path:
        return self._root

    @property
    def schema_directory(self) -> Path:
        return self._root / "schemas" / "v1"

    @property
    def fixture_directory(self) -> Path:
        return self._root / "fixtures" / "v1"

    def _shared(self) -> tuple[ModuleType, ModuleType]:
        if self._contracts is None or self._semantic is None:
            with _LOAD_LOCK:
                if self._contracts is None or self._semantic is None:
                    self._contracts, self._semantic = _import_shared_modules(self._root)
                    self._registry = self._contracts.SchemaRegistry(self.schema_directory)
        return self._contracts, self._semantic

    # -- documents ---------------------------------------------------------

    def manifest(self) -> dict[str, Any]:
        _shared_contracts, _ = self._shared()
        if self._manifest is None:
            self._manifest = json.loads((self.fixture_directory / "manifest.json").read_text(encoding="utf-8"))
        return self._manifest

    @property
    def contract_version(self) -> str:
        return str(self.manifest()["contractVersion"])

    def fixture(self, relative_path: str) -> dict[str, Any]:
        _shared_contracts, _ = self._shared()
        return json.loads((self.fixture_directory / relative_path).read_text(encoding="utf-8"))

    def validate(self, schema: str, document: Mapping[str, Any]) -> list[str]:
        """JSON Schema violations, empty when the document is valid."""
        self._shared()
        assert self._registry is not None
        return self._registry.validate(document, schema)

    def violations(self, schema: str, document: Mapping[str, Any]) -> list[str]:
        """Schema and semantic violations, labelled so a caller can log them."""
        _shared_contracts, shared_semantic = self._shared()
        messages = [f"schema: {error}" for error in self.validate(schema, document)]
        messages.extend(
            f"{violation.code}: {violation.message}" for violation in shared_semantic.run_checks(schema, document)
        )
        return messages

    def violation_codes(self, schema: str, document: Mapping[str, Any]) -> list[str]:
        """The codes a document trips: `schema`, or the semantic rule names."""
        _shared_contracts, shared_semantic = self._shared()
        codes = ["schema"] if self.validate(schema, document) else []
        codes.extend(violation.code for violation in shared_semantic.run_checks(schema, document))
        return codes

    def require(self, schema: str, document: Mapping[str, Any]) -> dict[str, Any]:
        """Return the document, or raise `ContractViolation` naming every violation."""
        problems = self.violations(schema, document)
        if problems:
            raise ContractViolation(schema, problems)
        return dict(document)

    # -- digests and secrets ----------------------------------------------

    def canonical_json(self, value: Any) -> str:
        shared_contracts, _ = self._shared()
        try:
            return str(shared_contracts.canonical_json(value))
        except shared_contracts.ContractError as error:  # type: ignore[attr-defined]
            raise ContractViolation("parameters", [str(error)]) from error

    def parameters_digest(self, parameters: Any) -> str:
        shared_contracts, _ = self._shared()
        try:
            return str(shared_contracts.parameters_digest(parameters))
        except shared_contracts.ContractError as error:  # type: ignore[attr-defined]
            raise ContractViolation("parameters", [str(error)]) from error

    def forbidden_paths(self, document: Mapping[str, Any]) -> list[str]:
        shared_contracts, _ = self._shared()
        return list(shared_contracts.find_forbidden_keys(document))

    def describe(self) -> dict[str, Any]:
        try:
            _shared_contracts, _ = self._shared()
            return {
                "status": "ok",
                "contractVersion": self.contract_version,
                "schemaDirectory": str(self.schema_directory),
                "fixtureDirectory": str(self.fixture_directory),
                "fixtureCount": len(self.manifest()["fixtures"]),
            }
        except (ContractUnavailable, OSError, KeyError, json.JSONDecodeError) as error:
            return {"status": "unavailable", "detail": str(error)}


def load_runtime(explicit: str | Path | None = None) -> ContractRuntime:
    """The process-wide runtime for one checkout, or `ContractUnavailable`."""
    root = discover_shared_types_dir(explicit)
    if root is None:
        raise ContractUnavailable(
            "packages/shared-types was not found; set "
            f"{CONTRACTS_ENV_VAR} to the package directory so the AI service can use the "
            "authoritative schemas, digests and fixtures"
        )
    runtime = _CACHE.get(root)
    if runtime is None:
        runtime = ContractRuntime(root)
        _CACHE[root] = runtime
    return runtime
