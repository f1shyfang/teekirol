/**
 * The checked-in Conversations OpenAPI artifact, read as bounded facts.
 *
 * The acceptance driver compares answers it really received against the contract this repository
 * publishes (`packages/conversations/openapi/v1.yaml`), so the expectations are the artifact's own
 * and not a second table maintained beside it. This module is the small, closed reader that makes
 * that possible: the artifact's YAML is loaded by the same configured interpreter the driver already
 * requires for the assistant, through PyYAML's own `SafeLoader` — the loader `uvicorn[standard]`
 * already supplies in this repository's fixture environment — and nothing else. There is no second
 * YAML grammar here to drift from the artifact's.
 *
 * The loader is `SafeLoader` with one established extension: a mapping that repeats a key is refused
 * instead of silently keeping its last value, because a half-read contract would turn a parity
 * assertion into a tautology. The child reads one JSON request (`{"path": ...}`) from stdin, opens
 * only the file that request names, refuses anything larger than this reader's bound, and writes one
 * JSON document to stdout. It prints no other line, imports nothing of this repository and echoes no
 * artifact text back.
 *
 * What comes back is facts only — the operations with their declared answers, the error code map,
 * the named schemas and a `$ref` resolver — so a caller can walk a real body through the artifact's
 * own required names, declared names, enums, constants and patterns. One declared answer is resolved
 * per operation and status: the response `$ref` it reached, the body schema node with the schema
 * `$ref`s and `allOf` intersections it names, the error codes an inline branch constrains, and every
 * response header with whether the artifact requires it. Nothing here prints anything or knows about
 * HTTP: the caller names the artifact and what it wants to compare.
 */
import { spawnSync } from 'node:child_process';

/** The largest artifact this reader accepts; the published one is a small fraction of it. */
const MAX_ARTIFACT_BYTES = 512 * 1024;

/** How long one artifact load may take before this run refuses it. */
const LOAD_TIMEOUT_MS = 30_000;

/** The methods one path item may carry, in the order this reader walks them. */
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

/**
 * The fixed loader the configured interpreter runs: PyYAML's `SafeLoader`, duplicate keys refused.
 *
 * `SafeLoader`'s own constructor is what stays installed — only the mapping tag is extended, so no
 * other tag can resolve to a Python object — and the document is answered as JSON.
 */
const LOADER_SOURCE = `
import json
import sys

import yaml

MAX_BYTES = ${MAX_ARTIFACT_BYTES}


class BoundedSafeLoader(yaml.SafeLoader):
    """PyYAML's safe loader, with repeated mapping keys refused."""


def construct_mapping(loader, node, deep=False):
    loader.flatten_mapping(node)
    seen = set()
    for key_node, _value_node in node.value:
        key = loader.construct_object(key_node, deep=deep)
        try:
            repeated = key in seen
        except TypeError:
            raise yaml.constructor.ConstructorError(
                "while constructing a mapping",
                node.start_mark,
                "found an unhashable key",
                key_node.start_mark,
            )
        if repeated:
            raise yaml.constructor.ConstructorError(
                "while constructing a mapping",
                node.start_mark,
                "found a repeated key %r" % (key,),
                key_node.start_mark,
            )
        seen.add(key)
    return yaml.SafeLoader.construct_mapping(loader, node, deep=deep)


BoundedSafeLoader.add_constructor(
    yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, construct_mapping
)


def main():
    request = json.load(sys.stdin)
    if not isinstance(request, dict) or not isinstance(request.get("path"), str):
        raise SystemExit("the loader request names no artifact path")
    with open(request["path"], "rb") as handle:
        data = handle.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise SystemExit("the artifact is larger than this reader bounds")
    document = yaml.load(data.decode("utf-8"), Loader=BoundedSafeLoader)
    json.dump(document, sys.stdout)


main()
`;

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function artifactRefusal(message) {
  return new TypeError(`contract artifact: ${message}`);
}

/**
 * One artifact file's parsed document, loaded by one configured interpreter.
 *
 * The request carries only the path the caller already checked, so the child reads the checked-in
 * fixed artifact and nothing else, and its answer is one JSON document: a load that refuses the file
 * is reported as a bounded status, never as the child's own output.
 */
function loadArtifactDocument(path, interpreter) {
  if (typeof interpreter !== 'string' || interpreter.trim() === '') {
    throw artifactRefusal('no interpreter was named to load the artifact');
  }
  const child = spawnSync(interpreter, ['-c', LOADER_SOURCE], {
    input: JSON.stringify({ path }),
    encoding: 'utf8',
    timeout: LOAD_TIMEOUT_MS,
    maxBuffer: MAX_ARTIFACT_BYTES * 8,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', PYTHONDONTWRITEBYTECODE: '1' },
  });
  if (child.error !== undefined && child.error !== null) {
    const reason = child.error.code ?? child.error.name ?? 'error';
    throw artifactRefusal(`the artifact could not be loaded (${reason})`);
  }
  if (child.status !== 0) {
    throw artifactRefusal(`the loader refused the artifact (status=${child.status ?? 'signal'})`);
  }
  try {
    return JSON.parse(child.stdout);
  } catch {
    throw artifactRefusal('the loader did not answer the artifact as one JSON document');
  }
}

/** The schema name one node refers to, when it refers to one. */
function refName(node) {
  if (!isRecord(node)) return null;
  const reference = node.$ref;
  if (typeof reference !== 'string') return null;
  const tail = reference.split('/').at(-1);
  return typeof tail === 'string' && tail !== '' ? tail : null;
}

/** Follow one JSON pointer inside the artifact, for a node that is a `$ref`. */
function dereference(node, root) {
  let current = node;
  const seen = new Set();
  while (isRecord(current) && typeof current.$ref === 'string') {
    const reference = current.$ref;
    if (seen.has(reference)) throw artifactRefusal('a reference resolves to itself');
    seen.add(reference);
    if (!reference.startsWith('#/')) throw artifactRefusal('a reference points outside the artifact');
    current = reference
      .slice(2)
      .split('/')
      .reduce((target, key) => (isRecord(target) ? target[key] : undefined), root);
    if (current === undefined) throw artifactRefusal('a reference names nothing the artifact declares');
  }
  return current;
}

/**
 * One response's declared headers: exact names, and whether the artifact requires each of them.
 *
 * A header node is the artifact's own `$ref` to a component header, so the requirement is read where
 * the artifact states it rather than assumed from the header's name.
 */
function responseHeaderFacts(answer, root) {
  const declared = isRecord(answer.headers) ? answer.headers : {};
  return Object.entries(declared).map(([name, node]) => {
    const header = dereference(node, root);
    if (!isRecord(header)) throw artifactRefusal(`the response header ${name} resolves to no declaration`);
    return { name, required: header.required === true };
  });
}

/** The `error.code` enum one inline intersection branch constrains, or null when it constrains none. */
function inlineErrorCodeEnum(branch) {
  if (!isRecord(branch)) return null;
  const properties = isRecord(branch.properties) ? branch.properties : null;
  const error = isRecord(properties?.error) ? properties.error : null;
  const errorProperties = isRecord(error?.properties) ? error.properties : null;
  const code = isRecord(errorProperties?.code) ? errorProperties.code : null;
  if (code === null) return null;
  const values = code.enum;
  if (!Array.isArray(values) || values.length === 0 || !values.every((value) => typeof value === 'string')) {
    throw artifactRefusal('an inline error code constraint is not a non-empty enum of strings');
  }
  return values;
}

/**
 * One response body schema's own facts.
 *
 * A body is either one schema `$ref` or an `allOf` intersection: the first branch is the schema it
 * extends and a later inline branch adds constraints to it — the closed error envelope intersect its
 * own allowed codes, here — so the refs and the constrained codes are reported separately.
 */
function responseBodyFacts(schema) {
  if (!isRecord(schema)) return { names: [], intersection: false, codes: [] };
  if (Array.isArray(schema.allOf)) {
    if (schema.allOf.length === 0) throw artifactRefusal('an intersection declares no branch');
    const names = [];
    const codes = [];
    for (const branch of schema.allOf) {
      const name = refName(branch);
      if (name !== null) {
        names.push(name);
        continue;
      }
      const branchCodes = inlineErrorCodeEnum(branch);
      if (branchCodes === null) {
        throw artifactRefusal('an intersection branch names no schema and constrains no error code');
      }
      codes.push(...branchCodes);
    }
    return { names, intersection: true, codes: [...new Set(codes)] };
  }
  const name = refName(schema);
  return { names: name === null ? [] : [name], intersection: false, codes: [] };
}

/**
 * Read one already-loaded artifact document into the facts the acceptance driver compares against.
 *
 * @param {unknown} root one artifact's parsed document
 * @returns {{
 *   operations: Record<string, {operationId: string, method: string, path: string,
 *     successStatus: number, statuses: number[], headers: string[], bodySchema: string | null,
 *     responses: Record<number, {
 *       status: number,
 *       responseRef: string | null,
 *       schema: Record<string, unknown> | null,
 *       schemaNames: string[],
 *       intersection: boolean,
 *       inlineCodes: string[],
 *       headers: {name: string, required: boolean}[],
 *       requiredHeaders: string[],
 *     }>}>,
 *   errorCodeStatus: Record<string, number>,
 *   maxRequestBytes: number | null,
 *   schema: (name: string) => Record<string, unknown> | null,
 *   resolve: (node: unknown) => unknown,
 *   response: (operationId: string, status: number) => Record<string, unknown> | null,
 *   responseForCode: (operationId: string, code: string) => Record<string, unknown> | null,
 * }}
 */
export function extractContractFacts(root) {
  if (!isRecord(root)) throw artifactRefusal('the artifact is not one mapping');
  if (!isRecord(root.paths)) throw artifactRefusal('the artifact declares no paths');
  const declaredSchemas = isRecord(root.components) && isRecord(root.components.schemas)
    ? root.components.schemas
    : {};
  if (Object.keys(declaredSchemas).length === 0) throw artifactRefusal('the artifact declares no schemas');

  // The transport bound the artifact itself declares, if it declares one. A document without it is
  // still a readable artifact; a lane that needs the number refuses rather than guessing it.
  const declaredMaxBytes = root['x-teekirol-max-request-bytes'];
  const maxRequestBytes = Number.isSafeInteger(declaredMaxBytes) && declaredMaxBytes > 0 ? declaredMaxBytes : null;

  const errorCodeStatus = {};
  const declaredCodes = root['x-teekirol-error-code-status'];
  if (!isRecord(declaredCodes)) throw artifactRefusal('the artifact declares no error code map');
  for (const [code, status] of Object.entries(declaredCodes)) {
    if (!Number.isInteger(status)) throw artifactRefusal(`the error code ${code} maps to a status that is not a number`);
    errorCodeStatus[code] = status;
  }

  const operations = {};
  for (const [path, item] of Object.entries(root.paths)) {
    if (!isRecord(item)) continue;
    for (const method of METHODS) {
      const operation = item[method];
      if (!isRecord(operation) || typeof operation.operationId !== 'string') continue;
      const declaredResponses = isRecord(operation.responses) ? operation.responses : {};
      const statuses = Object.keys(declaredResponses)
        .filter((key) => /^\d{3}$/u.test(key))
        .map(Number)
        .sort((left, right) => left - right);
      const successStatus = statuses.find((status) => status >= 200 && status < 300);
      if (successStatus === undefined) {
        throw artifactRefusal(`the operation ${operation.operationId} declares no success answer`);
      }
      // Every declared status is resolved here, not only the success: a refusal's own status, header
      // set, schema and allowed codes are what a caller has to hold a real answer against.
      const responses = {};
      for (const status of statuses) {
        const node = declaredResponses[String(status)];
        const answer = dereference(node, root);
        if (!isRecord(answer)) {
          throw artifactRefusal(`the response ${status} of ${operation.operationId} resolves to no declaration`);
        }
        const content = isRecord(answer.content) && isRecord(answer.content['application/json'])
          ? answer.content['application/json']
          : null;
        const schema = content !== null && isRecord(content.schema) ? content.schema : null;
        const body = responseBodyFacts(schema);
        const headers = responseHeaderFacts(answer, root);
        responses[status] = {
          status,
          responseRef: refName(node),
          schema,
          schemaNames: body.names,
          intersection: body.intersection,
          inlineCodes: body.codes,
          headers,
          requiredHeaders: headers.filter((header) => header.required).map((header) => header.name),
        };
      }
      const success = responses[successStatus];
      operations[operation.operationId] = {
        operationId: operation.operationId,
        method: method.toUpperCase(),
        path,
        successStatus,
        statuses,
        headers: success.headers.map((header) => header.name),
        bodySchema: success.schemaNames[0] ?? null,
        responses,
      };
    }
  }
  if (Object.keys(operations).length === 0) throw artifactRefusal('the artifact declares no operation');

  return {
    operations,
    errorCodeStatus,
    maxRequestBytes,
    /** One named schema exactly as the artifact declares it, or null. */
    schema(name) {
      return isRecord(declaredSchemas[name]) ? declaredSchemas[name] : null;
    },
    /** One node with its `$ref` chain followed inside the artifact. */
    resolve(node) {
      return dereference(node, root);
    },
    /**
     * One operation's declared answer for one status, or null when it declares none.
     *
     * A status is never inferred from a code map here: the caller names the status its lane expects.
     */
    response(operationId, status) {
      const declared = operations[operationId];
      if (declared === undefined || !Number.isInteger(status)) return null;
      return declared.responses[status] ?? null;
    },
    /**
     * One operation's declared answer for one contract code, or null.
     *
     * The answer is the status whose own inline code enum names that code for that operation, so a
     * code the operation does not declare for any status is a finding rather than a lookup that falls
     * back to the artifact's global code map.
     */
    responseForCode(operationId, code) {
      const declared = operations[operationId];
      if (declared === undefined || typeof code !== 'string') return null;
      return Object.values(declared.responses)
        .find((response) => response.inlineCodes.includes(code)) ?? null;
    },
  };
}

/**
 * Read the artifact at one path, loaded by one interpreter, into the facts to compare against.
 *
 * @param {{path: string, interpreter: string}} options the artifact the caller checked, and the
 *   interpreter this run already requires (its own PyYAML does the loading)
 * @returns {ReturnType<typeof extractContractFacts>}
 */
export function readContractArtifact({ path, interpreter }) {
  return extractContractFacts(loadArtifactDocument(path, interpreter));
}
