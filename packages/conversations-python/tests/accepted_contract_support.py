"""The independent contract oracle for the phase 6 accepted-contract group.

This module reads the authoritative OpenAPI artifact and decides, on its own,
what the eight published operations are and whether one wire answer belongs to
the contract. Nothing here imports the SDK, a serializer, a Node client, a
server component or another test module: the artifact is the only input, so an
expectation can never be produced by the implementation it is compared against.

It supplies three things to :mod:`test_accepted_contract`:

* a safe loader that refuses a repeated mapping key, compared after scalar keys
  are canonicalized, so a status map that spells ``200`` once as a number and
  once as a string is refused instead of silently keeping one of them;
* a local-reference resolver, and a derivation of every operation's verb, path
  template, required scopes, request media or zero-body rule, declared
  parameters, success status and schema, response headers and the closed
  per-status failure codes;
* a validating reader for one synthetic wire answer: the status must be
  declared, the declared response headers must be present, the body must parse
  as JSON and satisfy the declared schema before any projection is compared.

The reader fails closed. Every keyword it meets must be in
:data:`SUPPORTED_SCHEMA_KEYWORDS`; a keyword it does not implement (say
``oneOf``, ``not`` or a numeric bound) stops the validation rather than being
ignored, so an unsupported construct can never turn into a pass. The keywords
below are the ones the accepted revision actually uses under its published
routes, and a new keyword therefore has to be reviewed and implemented here
before this oracle can read the revised artifact.

Type matching is exhaustive, including the nullable branches this revision
uses: a branch that admits ``null`` also has to be matched by an exact type
when the value is anything else, and a schema that admits only ``null``
refuses every non-null value rather than treating "not null" as uninteresting.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path
from types import MappingProxyType
from typing import Any, Final, Iterator, Mapping, Sequence

import yaml  # type: ignore[import-untyped]  # the locked closure ships no stubs

#: Where the reviewed pins and the shared vectors live, relative to the checkout.
ACCEPTANCE_RELATIVE: Final[str] = "tests/acceptance/conversations-python"

#: The accepted-contract technical pin for this API pair.
PIN_FILE: Final[str] = f"{ACCEPTANCE_RELATIVE}/accepted-contract.json"

#: The authoritative artifact, at its location in the checkout.
CONTRACT_RELATIVE: Final[str] = "packages/conversations/openapi/v1.yaml"

#: Every schema keyword this oracle implements. Anything else is refused.
SUPPORTED_SCHEMA_KEYWORDS: Final[frozenset[str]] = frozenset(
    {
        "$ref",
        "type",
        "enum",
        "const",
        "properties",
        "required",
        "additionalProperties",
        "anyOf",
        "allOf",
        "items",
        "minLength",
        "maxLength",
        "maxProperties",
        "minimum",
        "maximum",
        "pattern",
        "format",
        # annotations that carry no assertion
        "description",
        "title",
        "default",
        "example",
        "examples",
        "x-teekirol-max-utf16-code-units",
    }
)

#: Every annotation-only keyword, kept apart from the asserting ones.
ANNOTATIONS: Final[frozenset[str]] = frozenset(
    {
        "description",
        "title",
        "default",
        "example",
        "examples",
        "x-teekirol-max-utf16-code-units",
    }
)

#: The formats this oracle decides. An unknown one is a preflight error.
FORMATS: Final[frozenset[str]] = frozenset({"uuid", "date-time", "uri-reference"})

#: The one component schema whose strings are Unicode scalar sequences.
#:
#: ``Cursor`` documents a nonempty sequence of Unicode scalar values, so an
#: isolated surrogate is not admitted in the component it resolves to. The rule
#: follows that component, not the reference spelling or the string type: another
#: schema with equal members, or ordinary message text, is unaffected.
CURSOR_SCHEMA: Final[str] = "Cursor"

#: The marker for a ``Cursor`` component that has not been resolved yet.
_UNRESOLVED: Final[object] = object()

#: The response fields of this surface that name exactly one value.
#:
#: A repeated one of these is ambiguous and is refused instead of reduced. The
#: repeatable fields stay out of this set: ``Cache-Control`` is a comma list with
#: its own exact policy, and ``WWW-Authenticate`` legitimately repeats.
SINGLETON_RESPONSE_HEADERS: Final[frozenset[str]] = frozenset(
    {"content-type", "location", "retry-after", "x-request-id"}
)


class OracleError(ValueError):
    """The artifact, the pin or one candidate value is not what the contract says."""


class Mismatch(OracleError):
    """One candidate value does not satisfy one branch; the schema itself is fine.

    Only this class may be swallowed while a union is tried: an unsupported
    keyword or a malformed declaration is an :class:`OracleError` and therefore
    always stops the read, even when a sibling branch would have accepted the
    candidate.
    """


# --------------------------------------------------------------------------- #
# Loading the artifact
# --------------------------------------------------------------------------- #


class UniqueKeySafeLoader(yaml.SafeLoader):  # type: ignore[misc]  # untyped base
    """PyYAML's safe loader with repeated and colliding mapping keys refused.

    Only the mapping tag is extended, so no other tag can resolve to a Python
    object. Keys are compared after canonicalization: the scalar spellings a
    YAML status map can use all name the same member, so ``200`` written once
    as a number and once as a string is one repeated key and stops the load.
    """


def _canonical_key(key: Any) -> Any:
    """Return the identity a mapping key is compared by."""

    if isinstance(key, bool):
        return ("scalar", "true" if key else "false")
    if isinstance(key, (int, float)):
        return ("scalar", str(key))
    if isinstance(key, str):
        return ("scalar", key)
    return ("other", repr(key))


def _construct_unique_mapping(
    loader: UniqueKeySafeLoader, node: yaml.MappingNode, deep: bool = False
) -> Any:
    loader.flatten_mapping(node)
    seen: set[Any] = set()
    for key_node, _value_node in node.value:
        key = loader.construct_object(key_node, deep=deep)
        identity = _canonical_key(key)
        if identity in seen:
            raise yaml.constructor.ConstructorError(
                "while constructing a mapping",
                node.start_mark,
                "found a repeated key %r" % (key,),
                key_node.start_mark,
            )
        seen.add(identity)
    return yaml.SafeLoader.construct_mapping(loader, node, deep=deep)


UniqueKeySafeLoader.add_constructor(
    yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, _construct_unique_mapping
)


def load_contract(raw: bytes) -> Mapping[str, Any]:
    """Load one artifact, refusing a repeated key and a non-mapping document."""

    loaded = yaml.load(raw, Loader=UniqueKeySafeLoader)
    if not isinstance(loaded, dict):
        raise OracleError("an OpenAPI artifact must be a mapping")
    return loaded


class Resolver:
    """Resolve local ``#/...`` references against one loaded document."""

    def __init__(self, document: Mapping[str, Any]) -> None:
        self._document = document

    @property
    def document(self) -> Mapping[str, Any]:
        """Return the loaded artifact this resolver reads."""

        return self._document

    def pointer(self, reference: Any) -> Any:
        """Return the node one local JSON pointer names."""

        if not isinstance(reference, str) or not reference.startswith("#/"):
            raise OracleError(f"only a local reference resolves: {reference!r}")
        node: Any = self._document
        for token in reference[2:].split("/"):
            token = token.replace("~1", "/").replace("~0", "~")
            if isinstance(node, Mapping):
                if token not in node:
                    raise OracleError(f"the reference {reference!r} does not resolve")
                node = node[token]
            elif isinstance(node, list) and token.isdigit():
                index = int(token)
                if index >= len(node):
                    raise OracleError(f"the reference {reference!r} does not resolve")
                node = node[index]
            else:
                raise OracleError(f"the reference {reference!r} does not resolve")
        return node

    def resolve(self, node: Any) -> Any:
        """Follow local references until a non-reference node is reached."""

        steps = 0
        while isinstance(node, Mapping) and "$ref" in node:
            if set(node) - {"$ref", "description"}:
                raise OracleError("a reference node carries assertions of its own")
            node = self.pointer(node["$ref"])
            steps += 1
            if steps > 32:
                raise OracleError("a reference cycle was reached")
        return node

    def schema(self, name: str) -> Any:
        """Return one named schema, resolved."""

        node = self.resolve({"$ref": f"#/components/schemas/{name}"})
        if not isinstance(node, Mapping):
            raise OracleError(f"the schema {name} is not an object")
        return node

    def iter_references(self, node: Any) -> Iterator[str]:
        """Yield every ``$ref`` string of one subtree, in document order."""

        if isinstance(node, Mapping):
            for key, value in node.items():
                if key == "$ref":
                    yield value
                    continue
                yield from self.iter_references(value)
        elif isinstance(node, list):
            for entry in node:
                yield from self.iter_references(entry)


def reference_name(reference: Any) -> str:
    """Return the last pointer token of one local reference."""

    if not isinstance(reference, str):
        raise OracleError(f"not a reference: {reference!r}")
    return reference.rsplit("/", 1)[-1]


def _schema_children(node: Mapping[str, Any], in_schema: bool) -> Iterator[tuple[Any, bool]]:
    """Yield every child of one node with whether it is itself a schema node."""

    for key, value in node.items():
        if key in ("example", "examples", "default", "enum", "const"):
            continue
        if key == "properties" and isinstance(value, Mapping):
            #: A property map only ever sits inside a schema, so every member
            #: value is a schema of its own, whether or not the map was reached
            #: in a schema position.
            for member in value.values():
                yield member, True
            continue
        if key in ("schema", "items", "additionalProperties") and isinstance(
            value, Mapping
        ):
            yield value, True
            continue
        if key in ("allOf", "anyOf") and isinstance(value, list):
            for entry in value:
                yield entry, True
            continue
        yield value, in_schema


def _walk_schema_positions(
    node: Any, in_schema: bool
) -> Iterator[Mapping[str, Any]]:
    """Yield every schema node of one subtree, in document order."""

    if isinstance(node, Mapping):
        if in_schema:
            yield node
        for child, child_is_schema in _schema_children(node, in_schema):
            yield from _walk_schema_positions(child, child_is_schema)
    elif isinstance(node, list):
        for entry in node:
            yield from _walk_schema_positions(entry, in_schema)


#: Path-item keys that are not an operation. Every other key of a path item has
#: to name a method this oracle publishes, which is checked while deriving.
PATH_ITEM_KEYS: Final[frozenset[str]] = frozenset(
    {"summary", "description", "servers", "parameters", "$ref"}
)

#: Every HTTP method name, and the subset this surface publishes.
HTTP_METHODS: Final[frozenset[str]] = frozenset(
    {"get", "put", "post", "delete", "options", "head", "patch", "trace"}
)
PUBLISHED_METHODS: Final[frozenset[str]] = frozenset({"get", "post"})

#: The keys one response object may carry, in the shape the artifact uses.
RESPONSE_KEYS: Final[frozenset[str]] = frozenset({"description", "headers", "content"})


def _schema_roots(document: Mapping[str, Any]) -> list[tuple[Any, bool]]:
    """Return every root of the artifact that can hold a schema node.

    This is the single schema-position walk: the keyword inventory and the
    enforcing validator both read it, so a construct cannot be discovered in
    one place and ignored in the other.
    """

    roots: list[tuple[Any, bool]] = []
    components = document.get("components", {})
    if not isinstance(components, Mapping):
        raise OracleError("the artifact publishes no components")
    schemas = components.get("schemas", {})
    if isinstance(schemas, Mapping):
        roots.extend((schema, True) for schema in schemas.values())
    #: Reusable parameters, responses, headers and request bodies carry schemas
    #: of their own; a response referenced by every route is only checked if
    #: they are walked.
    for section in ("parameters", "responses", "headers", "requestBodies"):
        entries = components.get(section, {})
        if isinstance(entries, Mapping):
            roots.extend((entry, False) for entry in entries.values())
    paths = document.get("paths", {})
    if not isinstance(paths, Mapping):
        raise OracleError("the artifact publishes no paths")
    for template, item in paths.items():
        if not isinstance(item, Mapping):
            raise OracleError(f"{template}: a path item is not an object")
        for key, value in item.items():
            if key in PATH_ITEM_KEYS:
                roots.append((value, False))
                continue
            if not isinstance(value, Mapping):
                raise OracleError(f"{template}: the {key!r} entry is not an object")
            roots.append((value, False))
    return roots


def _schema_nodes(document: Mapping[str, Any]) -> Iterator[Mapping[str, Any]]:
    """Yield every schema node of the artifact, in document order."""

    for root, in_schema in _schema_roots(document):
        yield from _walk_schema_positions(root, in_schema)


def _require_supported(node: Mapping[str, Any], path: str) -> None:
    """Refuse one schema node that uses a keyword this oracle cannot decide."""

    unknown = set(node) - SUPPORTED_SCHEMA_KEYWORDS
    if unknown:
        raise OracleError(
            f"{path}: unsupported schema keyword(s): " + ", ".join(sorted(unknown))
        )


def schema_keywords(document: Mapping[str, Any]) -> frozenset[str]:
    """Return every keyword the artifact uses in a schema position."""

    used: set[str] = set()
    for node in _schema_nodes(document):
        used.update(key for key in node if isinstance(key, str))
    return frozenset(used)


def assert_supported_keywords(document: Mapping[str, Any]) -> int:
    """Refuse one artifact that uses a schema keyword this oracle cannot decide.

    Every schema position is checked: components' schemas, reusable parameters,
    responses and headers, request bodies, parameter schemas and response
    bodies, at any depth below them. The keyword set is closed, so the caller can
    never read a document whose validation would silently ignore a construct.
    Returns the number of schema nodes visited, so the caller can assert the walk
    actually happened.
    """

    visited = 0
    for node in _schema_nodes(document):
        visited += 1
        _require_supported(node, f"schema node {visited}")
    return visited


# --------------------------------------------------------------------------- #
# Validating one value against one schema node
# --------------------------------------------------------------------------- #


def _type_names(declared: Any) -> frozenset[str]:
    """Return the closed set of JSON types one ``type`` keyword admits."""

    if isinstance(declared, str):
        names = frozenset({declared})
    elif isinstance(declared, list) and declared and all(isinstance(n, str) for n in declared):
        names = frozenset(declared)
    else:
        raise OracleError(f"an unusable type keyword: {declared!r}")
    unknown = names - {"object", "array", "string", "number", "integer", "boolean", "null"}
    if unknown:
        raise OracleError(f"an unknown JSON type: {sorted(unknown)}")
    return names


def _matches_type(value: Any, name: str) -> bool:
    """Whether one Python value is exactly the named JSON type."""

    if name == "null":
        return value is None
    if name == "boolean":
        return isinstance(value, bool)
    if name == "string":
        return isinstance(value, str)
    if name == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if name == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    if name == "array":
        return isinstance(value, list)
    if name == "object":
        return isinstance(value, Mapping)
    raise OracleError(f"an unknown JSON type: {name}")


_UUID_LITERAL: Final[re.Pattern[str]] = re.compile(
    r"\A[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\Z"
)

_DATE_TIME_LITERAL: Final[re.Pattern[str]] = re.compile(
    r"\A\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])"
    r"T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)\Z"
)

_ABSOLUTE_REFERENCE: Final[re.Pattern[str]] = re.compile(r"\A[A-Za-z][A-Za-z0-9+.-]*:")


def _format_matches(name: str, value: str) -> bool:
    """Decide one credited ``format`` keyword with ordinary semantics.

    ``uuid`` admits either hex case of the hyphenated form, ``date-time`` the
    RFC 3339 shape the artifact's own pattern describes, and ``uri-reference``
    the relative path references this surface sends in ``Location``. A format the
    oracle does not implement never reaches here: :meth:`Validator._structure`
    refuses it while the document is read.
    """

    if name == "uuid":
        return _UUID_LITERAL.fullmatch(value) is not None
    if name == "date-time":
        return _DATE_TIME_LITERAL.fullmatch(value) is not None
    if name == "uri-reference":
        return (
            value.startswith("/")
            and "#" not in value
            and _ABSOLUTE_REFERENCE.match(value) is None
            and not any(character.isspace() for character in value)
        )
    raise OracleError(f"an unsupported format: {name!r}")


def _is_scalar_sequence(value: str) -> bool:
    """Whether one string is a sequence of Unicode scalar values.

    A Python ``str`` may carry an unpaired surrogate code unit, which no Unicode
    scalar sequence admits; a genuine ``U+FFFD`` is itself an ordinary scalar.
    """

    return not any("\ud800" <= character <= "\udfff" for character in value)


def _grouped_headers(
    headers: Mapping[str, str | Sequence[str]],
) -> dict[str, tuple[str, ...]]:
    """Group one received header map by folded field name, keeping every value.

    Both shapes a caller can hold are read the same way: a flat
    ``{name: value}`` mapping, and a ``{name: [values]}`` mapping from a
    transport that keeps the repeated fields it received. Case is folded, so one
    field spelled twice differently is still one field and its multiplicity is
    counted once.
    """

    if not isinstance(headers, Mapping):
        raise OracleError("the received headers are not a mapping")
    grouped: dict[str, list[str]] = {}
    for name, values in headers.items():
        if not isinstance(name, str) or not name:
            raise OracleError("a received header is not named by a nonempty string")
        bucket = grouped.setdefault(name.lower(), [])
        if isinstance(values, str):
            bucket.append(values)
            continue
        if (
            isinstance(values, Sequence)
            and not isinstance(values, (bytes, bytearray))
            and all(isinstance(value, str) for value in values)
        ):
            bucket.extend(values)
            continue
        raise OracleError("a received header value is not a string")
    return {name: tuple(values) for name, values in grouped.items()}


class Validator:
    """Validate one candidate value against the artifact's own schemas."""

    def __init__(self, document: Mapping[str, Any]) -> None:
        self.document = document
        self.resolver = Resolver(document)
        self._cursor: Any = _UNRESOLVED

    def validate(self, value: Any, schema: Any, path: str = "value") -> None:
        """Require ``value`` to satisfy ``schema``, or raise :class:`OracleError`."""

        node = self.resolver.resolve(schema)
        if not isinstance(node, Mapping):
            raise OracleError(f"{path}: a schema node is not an object")
        self._structure(node, path)
        #: The scalar rule belongs to the component ``Cursor`` resolves to, so it
        #: is decided by that node's identity before the branch is matched: a
        #: reference alias or a direct use of :meth:`Resolver.schema` arrives at
        #: the same object, and a plain string declaration never matches it.
        cursor = node is self._cursor_component()

        if "allOf" in node:
            for branch in node["allOf"]:
                self.validate(value, branch, path)

        if "anyOf" in node:
            #: A branch that merely does not match is a mismatch and the union
            #: moves on. A branch the oracle cannot decide is an OracleError and
            #: always stops the read, even when a sibling would accept the
            #: candidate, so an unsupported construct never becomes a pass.
            accepted = False
            for branch in node["anyOf"]:
                try:
                    self.validate(value, branch, path)
                except Mismatch:
                    continue
                accepted = True
                break
            if not accepted:
                raise Mismatch(f"{path}: no union branch accepts the candidate")
        #: The sibling keywords of a union still apply, so the walk continues.

        if "type" in node:
            names = _type_names(node["type"])
            if not any(_matches_type(value, name) for name in names):
                raise Mismatch(f"{path}: not of the declared type {sorted(names)}")

        if "const" in node and value != node["const"]:
            raise Mismatch(f"{path}: not the declared constant")
        if "enum" in node and value not in node["enum"]:
            raise Mismatch(f"{path}: outside the declared enumeration")

        if isinstance(value, bool):
            pass
        elif isinstance(value, (int, float)):
            if "minimum" in node and value < node["minimum"]:
                raise Mismatch(f"{path}: below the declared minimum")
            if "maximum" in node and value > node["maximum"]:
                raise Mismatch(f"{path}: above the declared maximum")

        if isinstance(value, str):
            if cursor and not _is_scalar_sequence(value):
                raise Mismatch(f"{path}: is not a nonempty sequence of Unicode scalar values")
            if "minLength" in node and len(value) < int(node["minLength"]):
                raise Mismatch(f"{path}: shorter than the declared minimum")
            if "maxLength" in node and len(value) > int(node["maxLength"]):
                raise Mismatch(f"{path}: longer than the declared maximum")
            if "pattern" in node and re.search(str(node["pattern"]), value) is None:
                raise Mismatch(f"{path}: does not match the declared pattern")
            if "format" in node and not _format_matches(str(node["format"]), value):
                raise Mismatch(f"{path}: does not satisfy the declared format")

        if isinstance(value, Mapping):
            properties = node.get("properties", {})
            missing = [name for name in node.get("required", []) if name not in value]
            if missing:
                raise Mismatch(f"{path}: missing declared member(s) {sorted(missing)}")
            for name, member in value.items():
                if name in properties:
                    self.validate(member, properties[name], f"{path}.{name}")
                    continue
                additional = node.get("additionalProperties", True)
                if additional is False:
                    raise Mismatch(f"{path}: an undeclared member is present")
                if isinstance(additional, Mapping):
                    self.validate(member, additional, f"{path}.{name}")
            if "maxProperties" in node and len(value) > int(node["maxProperties"]):
                raise Mismatch(f"{path}: more members than the declared maximum")

        if isinstance(value, list) and "items" in node:
            for index, entry in enumerate(value):
                self.validate(entry, node["items"], f"{path}[{index}]")

    def _cursor_component(self) -> Any:
        """The one resolved ``Cursor`` component, or ``None`` when there is none.

        It is resolved once, by name, and then compared by identity, so no chain
        is walked a second time and a component that merely carries the same
        members can never be mistaken for it. A name that does not resolve, or a
        node that is not an object, is no component here on purpose: a candidate
        that actually reaches such a declaration is still refused, by this method's
        node check in :meth:`validate` or by :meth:`_structure`, and its refusal
        names the position instead of standing in for every other value.
        """

        if self._cursor is _UNRESOLVED:
            try:
                self._cursor = self.resolver.schema(CURSOR_SCHEMA)
            except OracleError:
                self._cursor = None
        return self._cursor

    def _structure(self, node: Mapping[str, Any], path: str, depth: int = 0) -> None:
        """Refuse a malformed declaration, whatever candidate value arrives.

        These checks run before any branch is matched and do not depend on the
        candidate's type, so a schema the oracle cannot decide is refused while
        the document is still being read. Every nested schema position of the
        node is checked too: a union whose first branch happens to accept the
        candidate can never hide a construct the oracle cannot decide in a later
        branch.
        """

        if depth > 64:
            raise OracleError(f"{path}: a schema is nested too deeply")
        _require_supported(node, path)
        if "type" in node:
            _type_names(node["type"])
        properties = node.get("properties")
        if properties is not None:
            if not isinstance(properties, Mapping):
                raise OracleError(f"{path}: an unusable properties map")
            for name, member in properties.items():
                if not isinstance(name, str) or not isinstance(member, Mapping):
                    raise OracleError(f"{path}: an unusable property declaration")
        required = node.get("required")
        if required is not None and not (
            isinstance(required, list) and all(isinstance(name, str) for name in required)
        ):
            raise OracleError(f"{path}: an unusable required list")
        if "items" in node and not isinstance(node["items"], Mapping):
            raise OracleError(f"{path}: an unusable items schema")
        additional = node.get("additionalProperties")
        if additional is not None and not isinstance(additional, (bool, Mapping)):
            raise OracleError(f"{path}: an unusable additionalProperties keyword")
        for key in ("allOf", "anyOf"):
            if key in node:
                branches = node[key]
                if not isinstance(branches, list) or not branches:
                    raise OracleError(f"{path}: an unusable {key} list")
                if not all(isinstance(branch, Mapping) for branch in branches):
                    raise OracleError(f"{path}: an unusable {key} branch")
        for key in ("enum",):
            if key in node and (not isinstance(node[key], list) or not node[key]):
                raise OracleError(f"{path}: an unusable enumeration")
        for key in ("minLength", "maxLength", "maxProperties", "minimum", "maximum"):
            if key in node:
                bound = node[key]
                if isinstance(bound, bool) or not isinstance(bound, (int, float)):
                    raise OracleError(f"{path}: an unusable {key} bound")
        if "pattern" in node:
            if not isinstance(node["pattern"], str):
                raise OracleError(f"{path}: an unusable pattern")
            try:
                re.compile(node["pattern"])
            except re.error as error:
                raise OracleError(f"{path}: an unusable pattern: {error}") from None
        if "format" in node and node["format"] not in FORMATS:
            raise OracleError(f"{path}: an unsupported format {node['format']!r}")
        for child, child_is_schema in _schema_children(node, True):
            if child_is_schema and isinstance(child, Mapping):
                self._structure(child, path, depth + 1)

    # ------------------------------------------------------------------ #
    # Whole answers
    # ------------------------------------------------------------------ #

    def operations(self) -> Mapping[str, "Operation"]:
        """Derive every published operation from the artifact.

        A path item is read key by key: the keys that are not an operation are
        skipped, every other key has to name one of the HTTP methods this
        surface publishes. A method that exists but is not published, or a key
        that is no method at all, is refused instead of being ignored.
        """

        derived: dict[str, Operation] = {}
        paths = self.document.get("paths")
        if not isinstance(paths, Mapping):
            raise OracleError("the artifact publishes no paths")
        for template, item in paths.items():
            if not isinstance(item, Mapping):
                raise OracleError(f"{template}: a path item is not an object")
            for key, value in item.items():
                if key in PATH_ITEM_KEYS:
                    if key == "parameters" and value:
                        raise OracleError(f"{template}: path-level parameters are not published")
                    continue
                if key not in HTTP_METHODS:
                    raise OracleError(f"{template}: {key!r} is not an HTTP method")
                if key not in PUBLISHED_METHODS:
                    raise OracleError(f"{template}: the {key.upper()} method is not published")
                if not isinstance(value, Mapping):
                    raise OracleError(f"{template}: the {key.upper()} operation is not an object")
                operation_id = value.get("operationId")
                if not isinstance(operation_id, str):
                    raise OracleError(f"{template}: an operation without an id")
                if operation_id in derived:
                    raise OracleError(f"the operation {operation_id} is published twice")
                derived[operation_id] = self._operation(
                    template, key, operation_id, value
                )
        return MappingProxyType(derived)

    def match_request(self, method: str, target: str) -> "Operation":
        """Return the one published operation an actual request target belongs to."""

        path = target.partition("?")[0]
        matched: list[Operation] = []
        for operation in self.operations().values():
            if operation.method != method.upper():
                continue
            template_parts = operation.template.strip("/").split("/")
            target_parts = path.strip("/").split("/")
            if len(template_parts) != len(target_parts):
                continue
            if all(
                literal == value or (literal.startswith("{") and bool(value))
                for literal, value in zip(template_parts, target_parts)
            ):
                matched.append(operation)
        if len(matched) != 1:
            raise OracleError(f"{len(matched)} published operations match one request target")
        return matched[0]

    def _operation(
        self, template: str, method: str, operation_id: str, operation: Mapping[str, Any]
    ) -> "Operation":
        scopes = operation.get("x-teekirol-scopes")
        if not isinstance(scopes, list) or not scopes or not all(
            isinstance(scope, str) and scope.startswith("conversations:")
            for scope in scopes
        ):
            raise OracleError(f"{operation_id}: unusable scopes {scopes!r}")
        body_rule = operation.get("x-teekirol-request-body")
        if body_rule not in ("application/json", "zero-bytes"):
            raise OracleError(f"{operation_id}: unusable request-body rule {body_rule!r}")
        request_body = operation.get("requestBody")
        request_media: str | None = None
        request_schema: str | None = None
        if body_rule == "application/json":
            if not isinstance(request_body, Mapping):
                raise OracleError(f"{operation_id}: a JSON body is declared without one")
            content = request_body.get("content")
            if not isinstance(content, Mapping) or list(content) != ["application/json"]:
                raise OracleError(f"{operation_id}: unusable request media")
            schema = content["application/json"].get("schema")
            if not isinstance(schema, Mapping) or "$ref" not in schema:
                raise OracleError(f"{operation_id}: the request schema is not a reference")
            request_media = "application/json"
            request_schema = reference_name(schema["$ref"])
        elif request_body is not None:
            raise OracleError(f"{operation_id}: a zero-byte operation declares a body")

        query: list[str] = []
        headers: list[str] = []
        path_parameters: list[str] = []
        for parameter in operation.get("parameters", []):
            node = self.resolver.resolve(parameter)
            location = node.get("in")
            name = node.get("name")
            if location == "query":
                query.append(name)
            elif location == "header":
                headers.append(name)
            elif location == "path":
                path_parameters.append(name)
            else:
                raise OracleError(f"{operation_id}: unusable parameter location {location!r}")

        statuses: dict[int, ResponseSpec] = {}
        for status, response in operation.get("responses", {}).items():
            if not isinstance(status, str) or not status.isdigit():
                raise OracleError(f"{operation_id}: unusable status {status!r}")
            node = self.resolver.resolve(response)
            if not isinstance(node, Mapping):
                raise OracleError(f"{operation_id}: the response {status} is not an object")
            unknown = set(node) - RESPONSE_KEYS
            if unknown:
                raise OracleError(
                    f"{operation_id}: the response {status} declares "
                    + ", ".join(sorted(unknown))
                )
            #: A declared header is read with its own declaration: the required
            #: flag decides whether an answer must carry it, and its schema
            #: decides what its value may be.
            declared_headers: dict[str, Any] = {}
            required_headers: list[str] = []
            for name, declaration in sorted(node.get("headers", {}).items()):
                if not isinstance(name, str):
                    raise OracleError(f"{operation_id}: an unusable response header name")
                header = self.resolver.resolve(declaration)
                if not isinstance(header, Mapping) or "schema" not in header:
                    raise OracleError(f"{operation_id}: the header {name} declares no schema")
                if header.get("required") is True:
                    required_headers.append(name)
                declared_headers[name] = header["schema"]
            content = node.get("content", {})
            media: str | None = None
            schema: Any = None
            codes: tuple[str, ...] = ()
            if content:
                if not isinstance(content, Mapping) or list(content) != ["application/json"]:
                    raise OracleError(f"{operation_id}: unusable response media")
                media = "application/json"
                schema = content["application/json"].get("schema")
                if not isinstance(schema, Mapping):
                    raise OracleError(f"{operation_id}: the response schema is missing")
                codes = self._declared_codes(schema)
                if codes and self._response_schema_name(schema) is not None:
                    raise OracleError(
                        f"{operation_id}: the answer {status} is both a body and a failure"
                    )
            elif required_headers or declared_headers:
                raise OracleError(f"{operation_id}: the empty answer {status} declares headers")
            statuses[int(status)] = ResponseSpec(
                status=int(status),
                keys=tuple(sorted(node)),
                headers=tuple(sorted(declared_headers)),
                required_headers=tuple(sorted(required_headers)),
                header_schemas=MappingProxyType(dict(declared_headers)),
                media=media,
                schema=schema,
                codes=codes,
            )

        successes = [status for status, spec in statuses.items() if spec.schema is not None and not spec.codes]
        if len(successes) != 1:
            raise OracleError(f"{operation_id}: {len(successes)} success statuses are declared")
        success = statuses[successes[0]]
        success_schema = self._response_schema_name(success.schema)
        if success_schema is None:
            raise OracleError(f"{operation_id}: the success body names no schema")
        for status, spec in statuses.items():
            if spec.schema is not None and status != successes[0] and not spec.codes:
                raise OracleError(f"{operation_id}: the answer {status} carries no codes")

        return Operation(
            operation_id=operation_id,
            method=method.upper(),
            template=template,
            scopes=tuple(scopes),
            request_media=request_media,
            request_schema=request_schema,
            query_parameters=tuple(query),
            header_parameters=tuple(headers),
            path_parameters=tuple(path_parameters),
            success_status=successes[0],
            success_schema=success_schema,
            success_headers=tuple(sorted(success.required_headers)),
            error_codes=MappingProxyType(
                {
                    status: spec.codes
                    for status, spec in statuses.items()
                    if status != successes[0]
                }
            ),
            statuses=MappingProxyType(dict(statuses)),
        )

    def _response_schema_name(self, schema: Mapping[str, Any]) -> str | None:
        """Return the referenced success schema name, or ``None`` for a failure."""

        if "$ref" in schema:
            name = reference_name(schema["$ref"])
            resolved = self.resolver.schema(name)
            if resolved.get("type") == "object":
                return name
            raise OracleError(f"the response schema {name} is not an object")
        return None

    def _declared_codes(self, schema: Mapping[str, Any]) -> tuple[str, ...]:
        """Return the closed failure codes one error answer declares."""

        codes: list[str] = []
        branches = schema.get("allOf", [schema])
        if not isinstance(branches, list):
            raise OracleError("an unusable allOf list")
        for branch in branches:
            node = self.resolver.resolve(branch)
            error = node.get("properties", {}).get("error")
            if not isinstance(error, Mapping):
                continue
            node = self.resolver.resolve(error)
            declared = node.get("properties", {}).get("code")
            if not isinstance(declared, Mapping):
                continue
            enum = self.resolver.resolve(declared).get("enum")
            if enum is not None:
                if not isinstance(enum, list) or not all(isinstance(code, str) for code in enum):
                    raise OracleError("an unusable failure-code enumeration")
                codes = list(enum)
        return tuple(codes)

    def validate_answer(
        self,
        operation: "Operation",
        status: int,
        headers: Mapping[str, str | Sequence[str]],
        body: bytes,
    ) -> Any:
        """Decide one wire answer before anything is projected from it.

        The order is the contract's: the status, then the cardinality and the
        declared values of the headers, then the media and the cache directive,
        then the closed failure code, and only then the shape of the body. A
        refusal names the operation, the status and the declared field it
        refused; it never echoes a header value or a body value, because the same
        reader is used where those are protected.

        ``headers`` may be the flat ``{name: value}`` mapping an offline caller
        writes or the ``{name: [values]}`` mapping a transport groups. Every
        received value is kept until the field's own cardinality is decided, so a
        repeated singleton is refused instead of silently reduced to its first
        value.
        """

        spec = operation.statuses.get(status)
        if spec is None:
            raise OracleError(f"{operation.operation_id}: the status {status} is not declared")
        where = f"{operation.operation_id}<{status}>"
        grouped = _grouped_headers(headers)
        repeated = sorted(
            name
            for name in grouped
            if name in SINGLETON_RESPONSE_HEADERS and len(grouped[name]) > 1
        )
        if repeated:
            raise OracleError(f"{where}: repeats the singleton field(s) {repeated}")
        lowered = {name: values[0] for name, values in grouped.items() if values}
        missing = [name for name in spec.required_headers if name.lower() not in lowered]
        if missing:
            raise OracleError(f"{where}: misses required header(s) {missing}")
        for name, schema in spec.header_schemas.items():
            for value in grouped.get(name.lower(), ()):
                self._validate_header(schema, value, f"{where} header {name}")
        if spec.media is None:
            if body:
                raise OracleError(f"{where}: carries a body")
            return None
        if not body:
            raise OracleError(f"{where}: carries no body")
        declared_media = lowered.get("content-type", "").split(";")[0].strip().lower()
        if declared_media != spec.media:
            raise OracleError(f"{where}: is not sent as {spec.media}")
        #: ``Cache-Control`` is a repeatable list, and the policy it has to name is
        #: still exactly one ``no-store`` once every received value is read.
        directives = [
            part.strip().lower()
            for value in grouped.get("cache-control", ())
            for part in value.split(",")
            if part.strip()
        ]
        if "cache-control" in grouped and directives != ["no-store"]:
            raise OracleError(f"{where}: may be cached")
        try:
            decoded = json.loads(body)
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise OracleError(f"{where}: is not JSON") from None
        if spec.codes:
            envelope = decoded.get("error") if isinstance(decoded, Mapping) else None
            code = envelope.get("code") if isinstance(envelope, Mapping) else None
            if code not in spec.codes:
                raise OracleError(f"{where}: carries a failure code outside its declared set")
        self.validate(decoded, spec.schema, where)
        request_id = lowered.get("x-request-id")
        if "x-request-id" in lowered:
            envelope = decoded.get("error") if isinstance(decoded, Mapping) else None
            if isinstance(envelope, Mapping) and envelope.get("requestId") != request_id:
                raise OracleError(f"{where}: carries another request id than its header")
        return decoded

    def _validate_header(self, schema: Any, value: Any, path: str) -> None:
        """Validate one received header value against its own declaration.

        A header arrives as text, so an ``integer`` or ``number`` declaration is
        read as the decimal it must be and anything else is refused; every other
        declaration sees the text as it arrived.
        """

        node = self.resolver.resolve(schema)
        if not isinstance(node, Mapping):
            raise OracleError(f"{path}: a schema node is not an object")
        declared = node.get("type")
        if declared in ("integer", "number"):
            text = str(value)
            if re.fullmatch(r"-?[0-9]+", text) is None:
                raise OracleError(f"{path}: is not a decimal integer")
            self.validate(int(text), node, path)
            return
        self.validate(str(value), node, path)


@dataclass(frozen=True, slots=True)
class ResponseSpec:
    """One declared answer of one operation."""

    status: int
    keys: tuple[str, ...]
    headers: tuple[str, ...]
    required_headers: tuple[str, ...]
    header_schemas: Mapping[str, Any]
    media: str | None
    schema: Any
    codes: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class Operation:
    """One published operation, derived from the artifact alone."""

    operation_id: str
    method: str
    template: str
    scopes: tuple[str, ...]
    request_media: str | None
    request_schema: str | None
    query_parameters: tuple[str, ...]
    header_parameters: tuple[str, ...]
    path_parameters: tuple[str, ...]
    success_status: int
    success_schema: str
    success_headers: tuple[str, ...]
    error_codes: Mapping[int, tuple[str, ...]]
    statuses: Mapping[int, ResponseSpec]


# --------------------------------------------------------------------------- #
# The reviewed pins
# --------------------------------------------------------------------------- #


@dataclass(frozen=True, slots=True)
class Pin:
    """The reviewed identity of one authoritative artifact."""

    path: str
    openapi: str
    info_version: str
    contract_status: str
    git_blob: str
    sha256: str
    bytes: int


def _pin(payload: Mapping[str, Any], label: str) -> Pin:
    contract = payload.get("contract")
    if not isinstance(contract, Mapping):
        raise OracleError(f"{label}: the pin carries no contract block")
    pin = Pin(
        path=str(contract.get("path")),
        openapi=str(contract.get("openapi")),
        info_version=str(contract.get("info_version")),
        contract_status=str(contract.get("contract_status")),
        git_blob=str(contract.get("git_blob")),
        sha256=str(contract.get("sha256")),
        bytes=int(contract.get("bytes", -1)),
    )
    if pin.path != CONTRACT_RELATIVE:
        raise OracleError(f"{label}: the pin names {pin.path!r}")
    if not re.fullmatch(r"[0-9a-f]{40}", pin.git_blob):
        raise OracleError(f"{label}: the pin's Git blob is not one full id")
    if not re.fullmatch(r"[0-9a-f]{64}", pin.sha256):
        raise OracleError(f"{label}: the pin's SHA-256 is not one full digest")
    if pin.bytes <= 0:
        raise OracleError(f"{label}: the pin records no byte length")
    return pin


def load_pin(repository_root: Path) -> tuple[Pin, Pin, Mapping[str, Any]]:
    """Return the accepted pin, the superseded frozen pin and the whole record."""

    record_path = repository_root / PIN_FILE
    try:
        payload = json.loads(record_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise OracleError(f"the accepted pin could not be read: {error}") from None
    if not isinstance(payload, Mapping):
        raise OracleError("the accepted pin is not a mapping")
    accepted = _pin(payload, "accepted")
    provenance = payload.get("superseded")
    if not isinstance(provenance, Mapping):
        raise OracleError("the accepted pin records no superseded revision")
    frozen = _pin(provenance, "superseded")
    if accepted.git_blob == frozen.git_blob:
        raise OracleError("the accepted and superseded pins name one artifact")
    for key in ("api_base_commit", "combined_replay_commit"):
        value = payload.get(key)
        if not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{40}", value):
            raise OracleError(f"the accepted pin records no {key}")
    return accepted, frozen, payload


def parse_suffix(suffix: str) -> Sequence[tuple[str, str]]:
    """Split one literal query suffix into its ordered raw name/value pairs."""

    if suffix == "":
        return ()
    if not suffix.startswith("?"):
        raise OracleError(f"a literal suffix starts with '?': {suffix!r}")
    pairs: list[tuple[str, str]] = []
    for part in suffix[1:].split("&"):
        if "=" not in part:
            raise OracleError(f"a literal pair carries '=': {part!r}")
        name, _, value = part.partition("=")
        pairs.append((name, value))
    return tuple(pairs)
