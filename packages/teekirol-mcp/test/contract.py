"""Independent oracle for the approved Teekirol MCP catalog.

This module holds its own copy of every approved literal and checks the
observed records against it. It never imports the package under test.

Two inputs:

* the pinned source document, materialised from Git by the supervisor as a
  local file (`--source`), used to re-derive the two GET operations, their
  response refs and the ConversationState schema;
* an observations file (`--observations`) written by the unit suite when
  `TEEKIROL_MCP_OBSERVATIONS` is set, holding the four descriptors and every
  approved success and error result.

Usable as a CLI for local JSON data and importable by the install harness:

    failures = contract.check(contract.load_observations(path), contract.load_source(src))

Local refs are resolved here; no resolver, network or remote ref is used. The
fixture validates against a Draft 2020-12 root that carries the State ref and
the `components` it points at, so every lookup stays inside that root.
Timestamps are checked by explicit calendar parsing because the installed
`jsonschema` build ships no `date-time` format plugin. An invalid timestamp
control proves the check is live.
"""

from __future__ import annotations

import argparse
import copy
import datetime
import hashlib
import json
import re
import sys
from pathlib import Path
from typing import Any

import jsonschema
import yaml
from importlib.metadata import version as package_version

SOURCE = {
    "status": "curated-preview",
    "commit": "42809b39fc0c86ab066543eb8e69edec450745e2",
    "path": "packages/conversations/openapi/v1.yaml",
    "blob": "7b731571fd1c132d8cfd2bc4639ce26032336828",
    "sha256": "bc0d195864cf0c4ef929af6754e7bd1f97dfe8d5b8b5d6c8f0a3868c14c10c9d",
}

GUIDE = {
    "id": "sdk-read-quickstart",
    "title": "Conversations SDK read quickstart",
    "summary": "Inspect two preview GET contracts and an empty conversation fixture.",
}

EXCERPT = (
    "The preview SDK exposes getConversation for conversation state and listMessages for a message "
    "page. Both GET requests carry zero body bytes. The empty-conversation fixture shows the seven fields of a synthetic getConversation success before a case is attached."
)

TOPICS = ["sdk", "reads"]
TOOL_NAMES = [
    "teekirol_find_docs",
    "teekirol_read_doc",
    "teekirol_get_operation",
    "teekirol_read_fixture",
]
ANNOTATIONS = {
    "readOnlyHint": True,
    "destructiveHint": False,
    "idempotentHint": True,
    "openWorldHint": False,
}
MAX_APPLICATION_BYTES = 4096

PROJECTIONS = {
    "getConversation": {
        "operationId": "getConversation",
        "method": "GET",
        "path": "/v1/conversations/{conversationId}",
        "parameters": [
            {"name": "conversationId", "in": "path", "required": True},
            {"name": "X-Teekirol-Subject", "in": "header", "required": True},
        ],
        "bodyRule": "zero-bytes",
        "scopes": ["conversations:read"],
        "responses": {
            "200": "#/components/schemas/ConversationState",
            "400": "#/components/responses/BadRequest",
            "401": "#/components/responses/InvalidCredential",
            "403": "#/components/responses/InsufficientScope",
            "404": "#/components/responses/NotFound",
            "413": "#/components/responses/PayloadTooLarge",
            "429": "#/components/responses/RateLimited",
            "503": "#/components/responses/TemporarilyUnavailable",
        },
    },
    "listMessages": {
        "operationId": "listMessages",
        "method": "GET",
        "path": "/v1/conversations/{conversationId}/messages",
        "parameters": [
            {"name": "conversationId", "in": "path", "required": True},
            {"name": "X-Teekirol-Subject", "in": "header", "required": True},
            {"name": "limit", "in": "query", "required": False},
            {"name": "cursor", "in": "query", "required": False},
        ],
        "bodyRule": "zero-bytes",
        "scopes": ["conversations:read"],
        "responses": {
            "200": "#/components/schemas/MessagePage",
            "400": "#/components/responses/BadRequestOrInvalidCursor",
            "401": "#/components/responses/InvalidCredential",
            "403": "#/components/responses/InsufficientScopeOrVerification",
            "404": "#/components/responses/NotFound",
            "413": "#/components/responses/PayloadTooLarge",
            "429": "#/components/responses/RateLimited",
            "503": "#/components/responses/TemporarilyUnavailable",
        },
    },
}
OPERATION_ORDER = ["getConversation", "listMessages"]
BODY_RULE_KEY = "x-teekirol-request-body"
SCOPES_KEY = "x-teekirol-scopes"
CONVERSATION_STATE_REF = "#/components/schemas/ConversationState"

FIXTURE_BODY = {
    "conversationId": "00000000-0000-4000-8000-000000000001",
    "createdAt": "2025-01-01T00:00:00.000Z",
    "access": "empty",
    "verificationState": "none",
    "challenge": None,
    "retrySubmissionId": None,
    "handoff": None,
}
FIXTURE_FIELDS = [
    "conversationId",
    "createdAt",
    "access",
    "verificationState",
    "challenge",
    "retrySubmissionId",
    "handoff",
]

SUCCESS_CALLS = [
    ("teekirol_find_docs", {"topic": "sdk"}),
    ("teekirol_find_docs", {"topic": "reads"}),
    ("teekirol_read_doc", {"id": GUIDE["id"]}),
    ("teekirol_get_operation", {"operationId": "getConversation"}),
    ("teekirol_get_operation", {"operationId": "listMessages"}),
    ("teekirol_read_fixture", {"fixtureId": "empty-conversation"}),
]

ERROR_CALLS = [
    ("teekirol_find_docs", None),
    ("teekirol_find_docs", {}),
    ("teekirol_find_docs", {"topic": "docs"}),
    ("teekirol_find_docs", {"topic": "SDK"}),
    ("teekirol_find_docs", {"topic": "sdk", "scope": "reads"}),
    ("teekirol_read_doc", None),
    ("teekirol_read_doc", ["sdk-read-quickstart"]),
    ("teekirol_read_doc", "sdk-read-quickstart"),
    ("teekirol_read_doc", {"id": "sdk-read-quickstart", "excerpt": ""}),
    ("teekirol_get_operation", {"operationId": "sendMessage"}),
    ("teekirol_get_operation", {"operationId": "getconversation"}),
    ("teekirol_read_fixture", {"fixtureId": "empty"}),
    ("teekirol_read_fixture", {"fixtureId": "empty-conversation", "reset": True}),
    ("teekirol_read_fixture", True),
]

INPUT_ENUMS = {
    "teekirol_find_docs": {"topic": TOPICS},
    "teekirol_read_doc": {"id": [GUIDE["id"]]},
    "teekirol_get_operation": {"operationId": OPERATION_ORDER},
    "teekirol_read_fixture": {"fixtureId": ["empty-conversation"]},
}

REJECTED_VALUES = ["SDK", "docs", "getconversation", "sendMessage", "scope", "verified", "POST"]

UUID4 = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
UTC_TIMESTAMP = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")


def versions() -> dict[str, str]:
    return {
        "python": sys.version.split()[0],
        "pyyaml": package_version("PyYAML"),
        "jsonschema": package_version("jsonschema"),
        "draft": "2020-12",
    }


# --- explicit format checks --------------------------------------------------


def is_utc_timestamp(value: Any) -> bool:
    """UTC date-time with exactly millisecond precision, via calendar parsing."""
    if not isinstance(value, str) or UTC_TIMESTAMP.match(value) is None:
        return False
    try:
        moment = datetime.datetime.strptime(value, "%Y-%m-%dT%H:%M:%S.%fZ")
    except ValueError:
        return False
    rebuilt = f"{moment:%Y-%m-%dT%H:%M:%S}.{moment.microsecond // 1000:03d}Z"
    return rebuilt == value


def is_uuid4(value: Any) -> bool:
    return isinstance(value, str) and UUID4.match(value) is not None


FORMAT_CHECKER = jsonschema.FormatChecker()


@FORMAT_CHECKER.checks("date-time", raises=(ValueError, TypeError))
def _check_datetime(value: Any) -> bool:
    if not is_utc_timestamp(value):
        raise ValueError("expected a UTC timestamp with millisecond precision")
    return True


@FORMAT_CHECKER.checks("uuid", raises=(ValueError, TypeError))
def _check_uuid4(value: Any) -> bool:
    if not is_uuid4(value):
        raise ValueError("expected a version 4 UUID")
    return True


def validator(schema: dict[str, Any]) -> jsonschema.Draft202012Validator:
    jsonschema.Draft202012Validator.check_schema(schema)
    return jsonschema.Draft202012Validator(schema, format_checker=FORMAT_CHECKER)


# --- source document ---------------------------------------------------------


def load_source(path: str | Path) -> dict[str, Any]:
    raw = Path(path).read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    document = yaml.safe_load(raw.decode("utf-8"))
    if not isinstance(document, dict):
        raise ValueError("source document is not a mapping")
    document["__source_sha256__"] = digest
    return document


def resolve_ref(document: dict[str, Any], ref: str) -> Any:
    if not isinstance(ref, str) or not ref.startswith("#/"):
        raise ValueError(f"non-local ref rejected: {ref!r}")
    node: Any = document
    for token in ref[2:].split("/"):
        token = token.replace("~1", "/").replace("~0", "~")
        if not isinstance(node, dict) or token not in node:
            raise ValueError(f"unresolved local ref: {ref}")
        node = node[token]
    return node


def refs_in(node: Any) -> list[str]:
    found: list[str] = []
    if isinstance(node, dict):
        for key, value in node.items():
            if key == "$ref":
                found.append(value)
            else:
                found.extend(refs_in(value))
    elif isinstance(node, list):
        for value in node:
            found.extend(refs_in(value))
    return found


def canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def source_operation(document: dict[str, Any], operation_id: str) -> tuple[str, dict[str, Any]]:
    for path, item in (document.get("paths") or {}).items():
        if not isinstance(item, dict):
            continue
        for method, operation in item.items():
            if isinstance(operation, dict) and operation.get("operationId") == operation_id:
                return path, {"method": method, "operation": operation}
    raise ValueError(f"source has no operationId {operation_id}")


def success_schema_ref(response: dict[str, Any]) -> Any:
    """A success response inlines its body, so its ref sits under the media type."""
    content = response.get("content")
    media = content.get("application/json") if isinstance(content, dict) else None
    schema = media.get("schema") if isinstance(media, dict) else None
    return schema.get("$ref") if isinstance(schema, dict) else None


def checked_ref(document: dict[str, Any], ref: Any, where: str) -> str:
    """Accept only a local ref whose whole target chain resolves here."""
    if not isinstance(ref, str):
        raise ValueError(f"{where} carries no local ref")
    resolve_ref(document, ref)
    for nested in refs_in(resolve_ref(document, ref)):
        resolve_ref(document, nested)
    return ref


def source_projection(document: dict[str, Any], operation_id: str) -> dict[str, Any]:
    """Re-derive one projection from the pinned document and local refs."""
    path, entry = source_operation(document, operation_id)
    operation = entry["operation"]
    parameters = []
    for parameter in operation.get("parameters") or []:
        if "$ref" in parameter:
            parameter = resolve_ref(document, parameter["$ref"])
        parameters.append(
            {"name": parameter.get("name"), "in": parameter.get("in"), "required": bool(parameter.get("required"))}
        )
    responses = {}
    for status, response in (operation.get("responses") or {}).items():
        if not isinstance(response, dict):
            raise ValueError(f"response {status} is not a mapping")
        ref = success_schema_ref(response) if str(status) == "200" else response.get("$ref")
        responses[str(status)] = checked_ref(document, ref, f"response {status}")
    return {
        "operationId": operation.get("operationId"),
        "method": entry["method"].upper(),
        "path": path,
        "parameters": parameters,
        "bodyRule": operation.get(BODY_RULE_KEY),
        "scopes": operation.get(SCOPES_KEY),
        "responses": responses,
    }


# --- closed-schema helper ----------------------------------------------------


def closed_errors(node: Any, where: str) -> list[str]:
    """Every object closed, every array a fixed ordered tuple, no composition."""
    if not isinstance(node, dict):
        return [f"{where}: schema node is not a mapping"]
    errors: list[str] = []
    # The alternative root carries both `properties` and `anyOf`; inspect it there.
    if "properties" in node and "anyOf" not in node:
        if node.get("type") != "object":
            errors.append(f"{where}: object root omits type")
        if node.get("additionalProperties") is not False:
            errors.append(f"{where}: object root is not closed")
        if node.get("required") != list(node["properties"]):
            errors.append(f"{where}: required does not match declared properties")
        for key, value in node["properties"].items():
            errors.extend(closed_errors(value, f"{where}.{key}"))
        return errors
    if "prefixItems" in node:
        if node.get("type") != "array":
            errors.append(f"{where}: tuple omits array type")
        if "items" in node:
            errors.append(f"{where}: tuple also declares items")
        if node.get("minItems") != len(node["prefixItems"]) or node.get("maxItems") != len(node["prefixItems"]):
            errors.append(f"{where}: tuple length is not fixed")
        for index, value in enumerate(node["prefixItems"]):
            errors.extend(closed_errors(value, f"{where}[{index}]"))
        return errors
    if "anyOf" in node:
        if node.get("type") != "object":
            errors.append(f"{where}: alternative root omits object type")
        if node.get("additionalProperties") is not False:
            errors.append(f"{where}: alternative root is not closed")
        if node.get("required") != list(node.get("properties") or {}):
            errors.append(f"{where}: alternative root required does not match declared properties")
        if len(node["anyOf"]) != 2:
            errors.append(f"{where}: expected exactly two alternatives")
        for key, value in (node.get("properties") or {}).items():
            if "$ref" in value:
                errors.append(f"{where}.{key}: root property uses $ref")
            elif len(value) == 1:
                if value.get("type") not in {"array", "object", "string", "integer", "number", "boolean"}:
                    errors.append(f"{where}.{key}: bare root property declares no JSON type")
            else:
                errors.extend(closed_errors(value, f"{where}.{key}"))
        for index, value in enumerate(node["anyOf"]):
            errors.extend(closed_errors(value, f"{where}.anyOf[{index}]"))
        return errors
    if "type" not in node:
        errors.append(f"{where}: node declares no type")
    for keyword in ("$ref", "oneOf", "allOf", "not"):
        if keyword in node:
            errors.append(f"{where}: node uses {keyword}")
    if "enum" in node:
        kind = node.get("type")
        if kind not in {"string", "integer", "boolean"}:
            errors.append(f"{where}: enum type is {kind}")
        if not node["enum"]:
            errors.append(f"{where}: empty enum")
    elif node.get("type") != "null":
        errors.append(f"{where}: unnamed scalar shape {node}")
    return errors


def projection_of(alternative: dict[str, Any]) -> dict[str, Any]:
    properties = alternative["properties"]
    return {
        "operationId": properties["operationId"]["enum"][0],
        "method": properties["method"]["enum"][0],
        "path": properties["path"]["enum"][0],
        "parameters": [
            {
                "name": item["properties"]["name"]["enum"][0],
                "in": item["properties"]["in"]["enum"][0],
                "required": item["properties"]["required"]["enum"][0],
            }
            for item in properties["parameters"]["prefixItems"]
        ],
        "bodyRule": properties["bodyRule"]["enum"][0],
        "scopes": [scope["enum"][0] for scope in properties["scopes"]["prefixItems"]],
        "responses": {status: ref["enum"][0] for status, ref in properties["responses"]["properties"].items()},
    }


# --- expected application objects --------------------------------------------


def expected_application(name: str, arguments: dict[str, Any] | None) -> dict[str, Any]:
    arguments = arguments or {}
    if name == "teekirol_find_docs":
        return {"topic": arguments["topic"], "documents": [GUIDE], "source": SOURCE}
    if name == "teekirol_read_doc":
        return {"id": GUIDE["id"], "title": GUIDE["title"], "excerpt": EXCERPT, "source": SOURCE}
    if name == "teekirol_get_operation":
        return {**PROJECTIONS[arguments["operationId"]], "source": SOURCE}
    if name == "teekirol_read_fixture":
        return {
            "fixtureId": "empty-conversation",
            "mode": "synthetic",
            "operationId": "getConversation",
            "status": 200,
            "body": FIXTURE_BODY,
            "source": SOURCE,
        }
    raise ValueError(f"unexpected tool {name}")


def output_schema_for(tools: list[dict[str, Any]], name: str) -> dict[str, Any]:
    for descriptor in tools:
        if descriptor.get("name") == name:
            return descriptor["outputSchema"]
    raise ValueError(f"missing descriptor {name}")


# --- checks ------------------------------------------------------------------


def check_source(document: dict[str, Any]) -> list[str]:
    failures: list[str] = []
    if document.get("__source_sha256__") != SOURCE["sha256"]:
        failures.append(f"source digest {document.get('__source_sha256__')} is not the pinned digest")
    for operation_id in OPERATION_ORDER:
        derived = source_projection(document, operation_id)
        if canonical(derived) != canonical(PROJECTIONS[operation_id]):
            failures.append(f"source projection {operation_id} differs: {canonical(derived)}")
    state_ref = PROJECTIONS["getConversation"]["responses"]["200"]
    state = resolve_ref(document, state_ref)
    for nested in refs_in(state):
        try:
            resolve_ref(document, nested)
        except ValueError as error:
            failures.append(f"{state_ref}: {error}")
    return failures


def state_validator(document: dict[str, Any]) -> jsonschema.Draft202012Validator:
    """A Draft 2020-12 root holding the State ref and the components it points at.

    The ref is checked here with the oracle's own local resolver, and every
    target it reaches is embedded in the same root document, so validation
    needs no resolver and cannot leave the file.
    """
    checked_ref(document, CONVERSATION_STATE_REF, "ConversationState")
    components = document.get("components")
    if not isinstance(components, dict):
        raise ValueError("source has no components for local refs")
    return validator({"$ref": CONVERSATION_STATE_REF, "components": components})


def check_fixture(document: dict[str, Any]) -> list[str]:
    failures: list[str] = []
    if list(FIXTURE_BODY) != FIXTURE_FIELDS:
        failures.append("fixture literal order drifted")
    if FIXTURE_BODY["access"] != "empty":
        failures.append("pinned fixture access is not empty")
    if not is_uuid4(FIXTURE_BODY["conversationId"]):
        failures.append("fixture conversationId is not a version 4 UUID")
    if not is_utc_timestamp(FIXTURE_BODY["createdAt"]):
        failures.append("fixture createdAt is not a UTC millisecond timestamp")

    try:
        state = state_validator(document)
        state.validate(FIXTURE_BODY)
        # Base schema negatives: only shapes the State schema itself rules out.
        for label, altered in (
            ("missing createdAt", {key: value for key, value in FIXTURE_BODY.items() if key != "createdAt"}),
            ("timestamp without milliseconds", {**FIXTURE_BODY, "createdAt": "2025-01-01T00:00:00Z"}),
            ("conversationId that is not a UUID", {**FIXTURE_BODY, "conversationId": "not-a-uuid"}),
            ("challenge that is not null", {**FIXTURE_BODY, "challenge": {}}),
        ):
            if state.is_valid(altered):
                failures.append(f"altered fixture accepted: {label}")
    except jsonschema.ValidationError as error:
        failures.append(f"fixture body fails ConversationState: {error.message}")
    except (ValueError, jsonschema.SchemaError) as error:
        failures.append(f"ConversationState is unusable: {error}")

    # Format enforcement controls: the explicit checks must reject bad values.
    if is_utc_timestamp("2025-01-01T00:00:00Z"):
        failures.append("timestamp control without milliseconds was accepted")
    if is_utc_timestamp("2025-02-30T00:00:00.000Z"):
        failures.append("timestamp control with an impossible calendar day was accepted")
    if is_uuid4("00000000-0000-0000-0000-000000000001"):
        failures.append("UUID control without version 4 was accepted")

    # `verified` is a valid access value, so the schema cannot rule it out; the
    # pinned fixture literal is what keeps the published body at `empty`.
    if canonical({**FIXTURE_BODY, "access": "verified"}) == canonical(FIXTURE_BODY):
        failures.append("pinned fixture literal accepted altered access")
    return failures


def check_descriptors(tools: list[dict[str, Any]]) -> list[str]:
    failures: list[str] = []
    if [tool.get("name") for tool in tools] != TOOL_NAMES:
        failures.append("descriptor names or order differ from the approved catalog")
        return failures
    for descriptor in tools:
        name = descriptor["name"]
        if sorted(descriptor) != ["annotations", "inputSchema", "name", "outputSchema"]:
            failures.append(f"{name}: descriptor keys are {sorted(descriptor)}")
        if canonical(descriptor.get("annotations")) != canonical(ANNOTATIONS):
            failures.append(f"{name}: annotations differ")
        for key in ("inputSchema", "outputSchema"):
            failures.extend(f"{name} {key}: {error}" for error in closed_errors(descriptor[key], f"{name}.{key}"))
        input_schema = descriptor["inputSchema"]
        if input_schema.get("type") != "object" or input_schema.get("additionalProperties") is not False:
            failures.append(f"{name}: input root is not a closed object")
        if input_schema.get("required") != list(input_schema.get("properties") or {}):
            failures.append(f"{name}: input required does not match properties")
        observed_enums = {key: value.get("enum") for key, value in input_schema.get("properties", {}).items()}
        if canonical(observed_enums) != canonical(INPUT_ENUMS[name]):
            failures.append(f"{name}: input enums differ: {canonical(observed_enums)}")
        try:
            for key in input_schema.get("properties", {}):
                validator(
                    {
                        "type": "object",
                        "properties": {key: input_schema["properties"][key]},
                        "required": [key],
                        "additionalProperties": False,
                    }
                )
        except jsonschema.SchemaError as error:
            failures.append(f"{name}: input schema is not valid Draft 2020-12: {error.message}")

    # Output schema effectiveness: the approved applications validate, a
    # projection with an altered value is rejected.
    for name, arguments in SUCCESS_CALLS:
        schema = output_schema_for(tools, name)
        application = expected_application(name, arguments)
        if not validator(schema).is_valid(application):
            failures.append(f"{name}: approved application does not satisfy its output schema")
    altered = {**PROJECTIONS["getConversation"], "method": "POST", "source": SOURCE}
    if validator(output_schema_for(tools, "teekirol_get_operation")).is_valid(altered):
        failures.append("altered projection was accepted by the operation output schema")
    return failures


def check_operation_root(tools: list[dict[str, Any]]) -> list[str]:
    failures: list[str] = []
    schema = output_schema_for(tools, "teekirol_get_operation")
    if schema.get("type") != "object" or schema.get("additionalProperties") is not False:
        failures.append("operation root is not a closed object")
        return failures
    expected_keys = ["operationId", "method", "path", "parameters", "bodyRule", "scopes", "responses", "source"]
    properties = schema.get("properties") or {}
    if schema.get("required") != expected_keys:
        failures.append(f"operation root required is {schema.get('required')}")
    if list(properties) != expected_keys:
        failures.append(f"operation root properties are {list(properties)}")
    if len(schema.get("anyOf") or []) != 2:
        failures.append("operation root does not hold exactly two alternatives")
        return failures
    observed = [projection_of(alternative) for alternative in schema["anyOf"]]
    expected = [PROJECTIONS[operation_id] for operation_id in OPERATION_ORDER]
    if canonical(observed) != canonical(expected):
        failures.append(f"operation alternatives differ: {canonical(observed)}")
    if properties.get("operationId", {}).get("enum") != OPERATION_ORDER:
        failures.append("operation root operationId enum differs")
    for key in ("method", "bodyRule"):
        if properties.get(key, {}).get("enum") != [PROJECTIONS["getConversation"][key]]:
            failures.append(f"operation root {key} enum differs")
    for key, kind in (("parameters", "array"), ("scopes", "array"), ("responses", "object")):
        if properties.get(key) != {"type": kind}:
            failures.append(f"operation root {key} is not the declared {kind}")
    if sorted(properties.get("source", {}).get("properties") or {}) != ["blob", "commit", "path", "sha256", "status"]:
        failures.append("operation root source properties differ")

    # Altered local copies of a projection and a fixture must fail comparison.
    altered_projection = copy.deepcopy(observed)
    altered_projection[1]["responses"]["200"] = "#/components/schemas/ConversationSummary"
    if canonical(altered_projection) == canonical(expected):
        failures.append("altered projection copy was not rejected")
    altered_fixture = copy.deepcopy(FIXTURE_BODY)
    altered_fixture["conversationId"] = "00000000-0000-4000-8000-00000000000a"
    if canonical(altered_fixture) == canonical(FIXTURE_BODY):
        failures.append("altered fixture copy was not rejected")
    return failures


def check_calls(observations: dict[str, Any], tools: list[dict[str, Any]]) -> list[str]:
    failures: list[str] = []
    calls = observations.get("calls") or []
    if len(calls) != len(SUCCESS_CALLS):
        failures.append(f"observed {len(calls)} success results, expected {len(SUCCESS_CALLS)}")
        return failures
    for index, (name, arguments) in enumerate(SUCCESS_CALLS):
        observed = calls[index]
        if observed.get("name") != name or canonical(observed.get("arguments")) != canonical(arguments):
            failures.append(f"success {index} is not {name} {canonical(arguments)}")
            continue
        application = expected_application(name, arguments)
        result = observed.get("result") or {}
        if canonical(result.get("structuredContent")) != canonical(application):
            failures.append(f"{name}: structuredContent differs: {canonical(result.get('structuredContent'))}")
        content = result.get("content")
        text = content[0].get("text") if isinstance(content, list) and content else None
        if not isinstance(text, str):
            failures.append(f"{name}: success envelope carries no text item")
            continue
        if sorted(result) != ["content", "structuredContent"]:
            failures.append(f"{name}: success envelope keys are {sorted(result)}")
        try:
            if json.loads(text) != application:
                failures.append(f"{name}: text is not the equivalent application JSON")
        except json.JSONDecodeError:
            failures.append(f"{name}: text is not parseable JSON")
        if json.dumps(json.loads(text), separators=(",", ":"), ensure_ascii=False) != text:
            failures.append(f"{name}: text is not the compact JSON encoding of the application")
        if len(text.encode("utf-8")) > MAX_APPLICATION_BYTES:
            failures.append(f"{name}: text exceeds {MAX_APPLICATION_BYTES} UTF-8 bytes")
        if not validator(output_schema_for(tools, name)).is_valid(application):
            failures.append(f"{name}: expected application fails the published output schema")
    return failures


def check_errors(observations: dict[str, Any]) -> list[str]:
    failures: list[str] = []
    errors = observations.get("errors") or []
    if len(errors) != len(ERROR_CALLS):
        failures.append(f"observed {len(errors)} error results, expected {len(ERROR_CALLS)}")
        return failures
    for index, (name, arguments) in enumerate(ERROR_CALLS):
        observed = errors[index]
        if observed.get("name") != name or canonical(observed.get("arguments")) != canonical(arguments):
            failures.append(f"error {index} is not {name} {canonical(arguments)}")
            continue
        result = observed.get("result") or {}
        content = result.get("content")
        message = content[0].get("text") if isinstance(content, list) and content else None
        if observed.get("reason") != "INVALID_ARGUMENT":
            failures.append(f"{name}: reason is {observed.get('reason')}")
        if message != "INVALID_ARGUMENT":
            failures.append(f"{name}: message is {message!r}")
        if result.get("isError") is not True:
            failures.append(f"{name}: isError is not true")
        if sorted(result) != ["content", "isError"]:
            failures.append(f"{name}: error envelope keys are {sorted(result)}")
        if isinstance(content, list) and len(content) != 1:
            failures.append(f"{name}: error envelope has {len(content)} content items")
        for rejected in REJECTED_VALUES:
            if isinstance(message, str) and rejected in message:
                failures.append(f"{name}: message echoes {rejected}")
    return failures


def check(observations: dict[str, Any], document: dict[str, Any]) -> list[str]:
    """Return every failed expectation; an empty list is a pass."""
    tools = observations.get("tools") or []
    failures: list[str] = []
    failures.extend(check_source(document))
    failures.extend(check_fixture(document))
    failures.extend(check_descriptors(tools))
    failures.extend(check_operation_root(tools))
    failures.extend(check_calls(observations, tools))
    failures.extend(check_errors(observations))
    return failures


def load_observations(path: str | Path) -> dict[str, Any]:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("observations are not a mapping")
    return data


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Independent contract oracle for the Teekirol MCP catalog.")
    parser.add_argument("--observations", required=True, help="observations JSON written by the unit suite")
    parser.add_argument("--source", required=True, help="pinned OpenAPI document from Git")
    parser.add_argument("--json", action="store_true", help="emit the summary as JSON")
    args = parser.parse_args(argv)

    try:
        document = load_source(args.source)
        observations = load_observations(args.observations)
        failures = check(observations, document)
    except (OSError, ValueError, yaml.YAMLError, jsonschema.SchemaError) as error:
        summary = {"ok": False, "versions": versions(), "failures": [f"oracle could not run: {error}"]}
    else:
        summary = {
            "ok": not failures,
            "versions": versions(),
            "source": {"path": SOURCE["path"], "sha256": document.get("__source_sha256__")},
            "failures": failures,
        }

    if args.json:
        print(json.dumps(summary, indent=2))
    else:
        print(f"contract oracle: {'pass' if summary['ok'] else 'fail'} ({canonical(summary['versions'])})")
        for failure in summary["failures"]:
            print(f"  - {failure}")
    return 0 if summary["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
