"""Independent reading of the Conversations wire, at the transport entry of one client.

The installed SDK already refuses a body or a status outside the published
contract, but it does so *after* it has read, classified and projected an answer,
and it says nothing about the headers a response must carry. This module is the
separate reading the mounted journey holds beside it, so the same answer is judged
twice, independently, at the only place where nothing is lost yet: the transport
entry, immediately after the complete response has been read and before any answer
is dropped, projected or summarised.

What it is, and what it is not:

* it reads the artifact the *installed distribution* ships, at the resource path
  that distribution puts it, and nothing else. There is no bundle handed to it, no
  table kept beside it, no second copy in this checkout and no fallback: the bytes
  are read here, their digest and length are compared with the hand-written
  accepted pin before they are read as a schema, and a mismatch is a refusal;
* it decides nothing about schemas, nullable branches, closed keywords, repeated
  mapping keys or the status of a declared failure code itself. All of that is
  :mod:`accepted_contract_support`, the reviewed strict oracle of the phase 6
  contract group, imported by its explicit trusted repository path: one
  implementation is therefore tested by that group's own cases *and* sees the real
  wire bytes of this journey. A non-scalar cursor string, a missing nullable member
  and an unsupported keyword are refused here exactly as they are refused there;
* the request half reuses the first batch's independent request-target oracle,
  :mod:`prepared_targets`. The page query grammar a target has to satisfy, the
  strict once-only percent decoder and the refusal of a key that is not
  ``limit``/``cursor`` are the ones that module already owns, so a target the
  installed client prepares is read by the same reference reading the phase 3
  contract group used;
* it opens no socket, starts no process, reads no file of its own, and prints
  nothing. It returns bounded issue labels (``status=404``, ``header=location``,
  ``body.error.code``) and never a value, a text, a token or a byte of a response.

A response whose status is not declared, whose required header is absent, whose
body is not JSON or does not satisfy the declared schema, or whose error code is
outside the declared enum for that status is an *issue*: the caller counts them and
fails the lane on the first non-empty set.
"""

from __future__ import annotations

import hashlib
import re
import sys
from importlib import resources
from pathlib import Path
from types import MappingProxyType
from typing import Any, Final, Mapping, Sequence

import prepared_targets

#: The reviewed strict oracle of the phase 6 contract group, imported by explicit path.
#:
#: ``-I`` prepends nothing, so the support module is named here at its trusted
#: repository path instead of being found by accident. It is the *same* module the
#: contract group's own cases test, which is the point: the reading that sees real
#: wire bytes is the reading whose nullable, closed-keyword and duplicate-key logic
#: is already exercised.
_SUPPORT_DIR: Final[Path] = Path(__file__).resolve().parents[3] / "packages/conversations-python/tests"
if str(_SUPPORT_DIR) not in sys.path:
    sys.path.insert(0, str(_SUPPORT_DIR))

import accepted_contract_support as support  # noqa: E402 - imported after the trusted path

#: The distribution and the package-relative resource that carries its artifact.
CONTRACT_PACKAGE: Final[str] = "teekirol_conversations"
CONTRACT_RESOURCE: Final[str] = "openapi/v1.yaml"

#: How many issues one answer may report; the rest are dropped so a log stays bounded.
MAX_ISSUES: Final[int] = 6

#: How much of one refusal this reading keeps, so a label can never become a body dump.
MAX_LABEL: Final[int] = 120

#: The characters a bounded issue label may carry. A reviewable label is a route name,
#: a status, a header name and a schema path; nothing a service sent survives this.
_SAFE_LABEL: Final[re.Pattern[str]] = re.compile(r"[^A-Za-z0-9 .:_=<>,\[\]{}$/'-]")


class WireOracleError(ValueError):
    """The artifact, the pin or the bytes an installation ships are not what this read needs."""


def installed_contract_bytes() -> bytes:
    """Return the exact artifact bytes the installed distribution carries."""

    try:
        return resources.files(CONTRACT_PACKAGE).joinpath(CONTRACT_RESOURCE).read_bytes()
    except (ModuleNotFoundError, FileNotFoundError, NotADirectoryError, OSError) as error:
        raise WireOracleError(
            f"the installed distribution carries no artifact ({type(error).__name__})"
        ) from error


def load_accepted_contract(
    repository_root: Path, expected_sha256: str | None = None
) -> tuple[Mapping[str, Any], str]:
    """Load the artifact this installation ships, at the accepted revision and no other.

    Four identities have to agree before one byte is read as a schema: the accepted
    pin's recorded SHA-256 and length, the digest and length of the installed bytes,
    and — when the parent measured those same bytes — the parent's digest. The load
    is the reviewed duplicate-key-safe one, so a status map that spells one member
    twice never silently keeps one of them.
    """

    try:
        accepted, _superseded, _record = support.load_pin(Path(repository_root))
    except support.OracleError as error:
        raise WireOracleError(f"the accepted pin cannot be read: {error}") from error
    raw = installed_contract_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    if digest != accepted.sha256:
        raise WireOracleError("the installed artifact is not the accepted revision")
    if len(raw) != accepted.bytes:
        raise WireOracleError("the installed artifact is not the accepted length")
    if expected_sha256 is not None and expected_sha256 != digest:
        raise WireOracleError("the installed artifact is not the one the parent measured")
    try:
        document = support.load_contract(raw)
    except support.OracleError as error:
        raise WireOracleError(f"the accepted loader refuses the artifact: {error}") from error
    except Exception as error:  # noqa: BLE001 - a repeated mapping key is refused by raising
        raise WireOracleError(
            f"the accepted loader refuses the artifact ({type(error).__name__})"
        ) from error
    return document, digest


def _label(error: BaseException) -> str:
    """One bounded, reviewable label for a refusal this reading already decided."""

    return _SAFE_LABEL.sub("", str(error))[:MAX_LABEL] or "refused"


def _single_values(grouped: Mapping[str, Sequence[str]]) -> dict[str, str]:
    """The one value per case-insensitive name the strict answer reader takes.

    A required header, the media, the cache directive and the request id are each a
    single field of this surface, so the first value of a repeated one is what the
    answer reader sees; the observation itself keeps every value it received.
    """

    single: dict[str, str] = {}
    for name, values in grouped.items():
        first = next(iter(values), None)
        if first is not None:
            single[str(name).lower()] = str(first)
    return single


class WireContract:
    """The installed artifact's own facts, as the wire reading applies them.

    The artifact is the only input: the operations, their methods, their path
    templates, their declared query parameters, which of them carry a body, their
    answers and the closed failure codes are all derived from it by the reviewed
    strict validator. This class adds exactly what a transport needs and nothing
    about what a schema means.
    """

    def __init__(self, document: Mapping[str, Any]) -> None:
        if not isinstance(document, Mapping):
            raise WireOracleError("the artifact is not one mapping")
        try:
            validator = support.Validator(document)
            derived = dict(validator.operations())
        except support.OracleError as error:
            raise WireOracleError(f"the artifact derives no operation: {error}") from error
        if not derived:
            raise WireOracleError("the artifact publishes no operation")
        self._validator = validator
        self._operations = MappingProxyType(derived)

    @property
    def operation_names(self) -> tuple[str, ...]:
        """The eight operation ids the artifact publishes, in its own order."""

        return tuple(self._operations)

    # ------------------------------------------------------------ method and path

    def classify(self, method: str, target: str) -> str:
        """Return the artifact's operation id for one method and request target.

        Both halves are needed — ``POST .../messages`` is the send and ``GET
        .../messages`` is the page — and a target outside the published templates is
        ``unknown`` rather than the nearest operation.
        """

        try:
            return self._validator.match_request(str(method), str(target)).operation_id
        except support.OracleError:
            return "unknown"

    # -------------------------------------------------------------- request half

    def check_request(self, operation: str, raw_target: str, content_length: int) -> list[str]:
        """Judge one dispatched request: its query and its body rule.

        ``raw_target`` is the exact request target (path and query) the client put on
        the wire, and ``content_length`` the bytes it carried. Which operations may
        carry a query and which carry zero body bytes are the artifact's own
        declarations, not a list kept here.
        """

        found = self._operations.get(operation)
        if found is None:
            return ["operation"]
        issues: list[str] = []
        _path, separator, _suffix = raw_target.partition("?")
        if separator != "":
            if not found.query_parameters:
                issues.append("query")
            else:
                try:
                    prepared_targets.parse_target(raw_target)
                except (prepared_targets.VectorError, prepared_targets.QueryDecodeError):
                    issues.append("query")
        bodyless = found.request_media is None
        if bodyless and content_length != 0:
            issues.append(f"body={content_length}")
        if not bodyless and content_length == 0:
            issues.append("body")
        return issues[:MAX_ISSUES]

    # ------------------------------------------------------------- response half

    def check_response(
        self,
        operation: str,
        status: int,
        header_values: Mapping[str, Sequence[str]],
        body: bytes,
    ) -> list[str]:
        """Judge one completed response with the reviewed strict answer reader.

        The status, the declared headers and their own schemas, the media, the cache
        directive, the closed failure-code enum, the request id and the body shape are
        decided in the contract's order by :mod:`accepted_contract_support`; what
        comes back here is either no issue at all or one bounded label saying which
        declaration the answer broke.
        """

        found = self._operations.get(operation)
        if found is None:
            return ["operation"]
        if status not in found.statuses:
            return [f"status={status}"]
        try:
            self._validator.validate_answer(
                found, status, _single_values(header_values), bytes(body)
            )
        except support.OracleError as error:
            return [_label(error)]
        return []
