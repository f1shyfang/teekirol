/**
 * The `contract` group: one fixed page query, read from three sides.
 *
 * The fixed vectors under `contract-vectors.json` describe four prepared page
 * targets. Both installed clients are driven against one synthetic fixture and the
 * request each one actually dispatches is captured; the *compiled server decoder of
 * this checkout* — never the SDK under test — then reads those bytes back. The group
 * therefore states one agreement, between the Python client, the Node client and the
 * compiled server, and nothing else.
 *
 * It is a separate module on purpose. `run.mjs` owns the heavy package/build lane and
 * this group is a small read-only comparison; the host harness hands over the git,
 * subprocess and reporting primitives both groups must share, so neither grows the
 * other's file.
 */

import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { resolveInstalledArtifact } from "../conversations/lib/installed-artifact.mjs";

const ACCEPTANCE_RELATIVE = "tests/acceptance/conversations-python";
const VECTORS_RELATIVE = `${ACCEPTANCE_RELATIVE}/contract-vectors.json`;
const CONTRACT_RELATIVE = "packages/conversations/openapi/v1.yaml";
const LOCKS_RELATIVE = "packages/conversations-python/locks";
const TESTS_RELATIVE = "packages/conversations-python/tests";
//: The API tree this checkout builds, and the one module the group reads its
//: decoder from. `--compiled-api` may point at any absolute build output.
const COMPILED_API_RELATIVE = "apps/api/dist";
const COMPILED_DECODER_RELATIVE = "conversations/http/body.js";
//: The source the compiled decoder is emitted from, read only to state its own export.
const SOURCE_DECODER_RELATIVE = "apps/api/src/conversations/http/body.ts";

//: The alphabet an issued cursor is written in: base64url without padding. The
//: contract fixes no cap of its own, only that the value is opaque and decoded once,
//: so this is what separates a token-shaped cursor from a wire-form scalar.
const TOKEN_SHAPED = /^[A-Za-z0-9_-]+$/;

//: The six page queries both clients refuse before any transport is touched.
const REFUSALS = [
  ["cursor", ""],
  ["cursor", 7],
  ["cursor", "surrogate"],
  ["limit", 0],
  ["limit", 101],
  ["limit", 1.5],
];

//: What a mounted server has to settle. The group records the decision it fixes
//: and leaves the observation pending instead of pretending to have run it.
export const CONTRACT_PENDING = [
  "the mounted refusal of a malformed percent escape and of a malformed UTF-8 sequence in the page query",
  "the mounted refusal of a syntactically valid cursor that is not an issued token",
];

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const sortedPairs = (document) =>
  Object.keys(document)
    .sort()
    .map((name) => [name, document[name]]);

function rawComponents(target) {
  const separator = target.indexOf("?");
  if (separator === -1) return [];
  return target
    .slice(separator + 1)
    .split("&")
    .map((part) => {
      const equals = part.indexOf("=");
      if (equals <= 0) throw new Error("a captured query pair carries no name and value");
      return [part.slice(0, equals), part.slice(equals + 1)];
    });
}

/**
 * Resolve the group's own inputs: the commit under test, its contract blob, the two
 * installed clients and one compiled API tree. Everything else is shared with the
 * package group, so this resolver stays the only group-specific one.
 */
export function resolveContractOptions(options, host) {
  const { assert, inputs } = host;
  const resolved = {
    group: options.group,
    sha: inputs.selected(options, "sha"),
    contractBlob: inputs.selected(options, "contractBlob"),
    repo: path.resolve(inputs.optionalValue(options, "repo") ?? host.repoFromScript),
    sdkPython: inputs.requiredPath(options, "sdkPython", "the installed dev-venv interpreter"),
    consumer: inputs.requiredPath(options, "consumer", "the external Node consumer directory"),
    work: path.resolve(inputs.optionalValue(options, "work") ?? tmpdir()),
    report: inputs.optionalValue(options, "report"),
  };
  resolved.locks = path.join(resolved.repo, LOCKS_RELATIVE);
  assert(
    realpathSync(resolved.repo) === realpathSync(host.repoFromScript),
    `--repo must be the worktree containing this script (${host.repoFromScript})`,
  );
  //: Every path this group executes or reads from has to sit outside the checkout,
  //: so nothing it observes can be a copy the tree already carries. This is stated
  //: before any of those paths is opened.
  const outsideCheckout = (key, value) =>
    assert(
      value !== resolved.repo && !value.startsWith(`${resolved.repo}${path.sep}`),
      `--${key} must be outside the checkout: ${value}`,
    );
  outsideCheckout("http-consumer", resolved.consumer);
  outsideCheckout("work", resolved.work);
  assert(
    /^[0-9a-f]{40}$/.test(resolved.sha ?? ""),
    `--sha must be one full 40-character commit id, got ${inputs.shownValue(options, "sha")}`,
  );
  assert(
    /^[0-9a-f]{40}$/.test(resolved.contractBlob ?? ""),
    `--contract-blob must be one full Git blob id, got ${inputs.shownValue(options, "contractBlob")}`,
  );
  assert(
    existsSync(resolved.sdkPython),
    `${inputs.origin(options, "sdkPython")} does not exist: ${resolved.sdkPython}`,
  );
  assert(
    existsSync(
      path.join(resolved.consumer, "node_modules", "@teekirol", "conversations", "package.json"),
    ),
    `${inputs.origin(options, "consumer")} holds no installed Node client: ${resolved.consumer}`,
  );
  const override = inputs.optionalValue(options, "compiledApi");
  resolved.compiledApi =
    override === undefined ? path.join(resolved.repo, COMPILED_API_RELATIVE) : override;
  if (override !== undefined) {
    //: A relative override would be read from the caller's working directory, so it
    //: is refused instead of resolved.
    assert(
      path.isAbsolute(override),
      `${inputs.origin(options, "compiledApi")} must be an absolute path`,
    );
    outsideCheckout("compiled-api", resolved.compiledApi);
  }
  assert(
    existsSync(path.join(resolved.compiledApi, COMPILED_DECODER_RELATIVE)),
    `the compiled wire decoder is missing from ${resolved.compiledApi}`,
  );
  return resolved;
}

function readJsonAtCommit(commit, relative, label, host) {
  let payload;
  try {
    payload = JSON.parse(host.readBlob(host.blobAt(commit, relative)).toString("utf8"));
  } catch (error) {
    throw new host.HarnessError(`${label} could not be read at ${commit}: ${error.message}`);
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new host.HarnessError(`${label} is not an object`);
  }
  return payload;
}

/** The fixed vectors, read at the commit under test and bound to the frozen pin. */
function contractVectors(commit, host) {
  const { assert, state } = host;
  const payload = readJsonAtCommit(commit, VECTORS_RELATIVE, "the shared vectors", host);
  assert(
    payload.group === "test_provisional_contract",
    `the shared vectors belong to ${payload.group}`,
  );
  const frozen = state.toolchain.contract;
  const pinned = payload.contract ?? {};
  assert(pinned.path === CONTRACT_RELATIVE, `the shared vectors pin ${pinned.path}`);
  assert(
    pinned.git_blob === frozen.gitBlob,
    `the shared vectors pin blob ${pinned.git_blob}, reviewed ${frozen.gitBlob}`,
  );
  assert(pinned.sha256 === frozen.sha256, "the shared vectors pin another frozen digest");
  assert(pinned.bytes === frozen.bytes, "the shared vectors pin another frozen length");
  const messagePath = payload.conversation_message_path;
  assert(
    typeof messagePath === "string" &&
      /^\/v1\/conversations\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/messages$/.test(
        messagePath,
      ),
    "the shared vectors fix no message path",
  );
  const cases = payload.prepared_targets;
  assert(Array.isArray(cases) && cases.length === 4, "exactly four prepared targets are fixed");
  for (const [index, entry] of cases.entries()) {
    assert(
      typeof entry.case === "string" && entry.case.length > 0,
      `prepared target ${index} carries no case name`,
    );
    assert(
      entry.target === `${messagePath}${entry.suffix}`,
      `prepared target ${entry.case} is not the fixed path plus its suffix`,
    );
    assert(/^[\x20-\x7e]*$/.test(entry.target), `prepared target ${entry.case} is not printable ASCII`);
    assert(
      entry.decoded !== null && typeof entry.decoded === "object" && !Array.isArray(entry.decoded),
      `prepared target ${entry.case} records no decoded values`,
    );
  }
  const decode = payload.reference_decode;
  assert(Array.isArray(decode) && decode.length > 0, "the shared vectors fix no single-component controls");
  const rejections = payload.reference_decode_rejections;
  assert(
    Array.isArray(rejections) && rejections.length > 0,
    "the shared vectors fix no refused single-component controls",
  );
  return { payload, cases, messagePath, decode, rejections };
}

/** Both installed clients' own contract artifacts, read through the closed resolver. */
function installedArtifacts(options, host) {
  const { assert, state } = host;
  const printed = host.run(
    options.sdkPython,
    [
      "-I",
      "-c",
      "import json, teekirol_conversations; print(json.dumps(list(teekirol_conversations.__path__)))",
    ],
    { exit: 0, cwd: state.work },
  ).stdout;
  let directories;
  try {
    directories = JSON.parse(printed);
  } catch {
    throw new host.HarnessError("the installed interpreter did not name its package directory");
  }
  assert(
    Array.isArray(directories) && directories.length === 1,
    `the installed SDK resolves ${directories?.length} package directories, expected exactly one`,
  );
  const artifacts = {
    python: resolveInstalledArtifact({ installedRoot: directories[0] }),
    node: resolveInstalledArtifact({
      installedRoot: path.join(options.consumer, "node_modules", "@teekirol", "conversations"),
    }),
  };
  for (const [language, artifact] of Object.entries(artifacts)) {
    assert(
      artifact.digest === state.source.contractSha256,
      `the installed ${language} contract is ${artifact.digest}, the commit carries ${state.source.contractSha256}`,
    );
    assert(
      artifact.size === state.source.contractBytes,
      `the installed ${language} contract is ${artifact.size} bytes, the commit carries ${state.source.contractBytes}`,
    );
  }
  return {
    python: { digest: artifacts.python.digest, size: artifacts.python.size },
    node: { digest: artifacts.node.digest, size: artifacts.node.size },
  };
}

/** The compiled server decoder this checkout built, linked and pinned to its source. */
function loadCompiledDecoder(compiledApi, repo, vectors, host) {
  const { assert } = host;
  const decoderPath = path.join(compiledApi, COMPILED_DECODER_RELATIVE);
  const decoder = createRequire(decoderPath)(decoderPath);
  const parse = decoder.parseConversationPageQuery;
  const decode = decoder.decodeQueryComponent;
  assert(typeof parse === "function", "the compiled module exports no page parser");
  assert(typeof decode === "function", "the compiled module exports no strict component decoder");
  //: The bytes of the module that was just loaded, recorded so the linkage below names the one
  //: artifact this group read and a rebuilt decoder can never be mistaken for it.
  const moduleBytes = readFileSync(decoderPath);
  const moduleSha256 = createHash("sha256").update(moduleBytes).digest("hex");
  const source = moduleBytes.toString("utf8");
  const start = source.indexOf("function parseConversationPageQuery");
  assert(start >= 0, "the compiled module defines no page parser");
  const next = source.indexOf("\nfunction ", start + 1);
  const linked = source.slice(start, next === -1 ? source.length : next);
  assert(
    linked.includes(parse.toString()),
    "the exported page parser is not the definition the compiled module carries",
  );
  //: The page parser has to read its parameter *name* and its parameter *value* through the strict
  //: helper, and through nothing else: a name compared against an undeclared spelling, or a value
  //: taken from a repaired escape, would both accept a target that only looks right. Both call
  //: sites are stated here, in the compiled body and then independently in the source export.
  const compiledCalls = linked.match(/decodeQueryComponent\(/gu) ?? [];
  assert(
    compiledCalls.length === 2,
    `the compiled page parser calls the component decoder ${compiledCalls.length} time(s), expected its name and its value`,
  );
  assert(
    /decodeQueryComponent\(\s*part\.slice\(0, equals\)\s*\)/u.test(linked) &&
      /decodeQueryComponent\(\s*part\.slice\(equals \+ 1\)\s*\)/u.test(linked),
    "the compiled page parser does not decode its parameter name and value from the halves it split",
  );
  const sourceText = readFileSync(path.join(repo, SOURCE_DECODER_RELATIVE), "utf8");
  assert(
    sourceText.includes("export function decodeQueryComponent"),
    "the decoder source exports no strict component decoder",
  );
  const sourceStart = sourceText.indexOf("export function parseConversationPageQuery");
  assert(sourceStart >= 0, "the decoder source exports no page parser");
  const sourceNext = sourceText.indexOf("\nexport function ", sourceStart + 1);
  const sourceLinked = sourceText.slice(
    sourceStart,
    sourceNext === -1 ? sourceText.length : sourceNext,
  );
  assert(
    (sourceLinked.match(/decodeQueryComponent\(/gu) ?? []).length === 2 &&
      sourceLinked.includes("decodeQueryComponent(part.slice(0, equals))") &&
      sourceLinked.includes("decodeQueryComponent(part.slice(equals + 1))"),
    "the source page parser does not decode its parameter name and value with the strict helper",
  );
  const controls = [];
  for (const pair of vectors.decode) {
    assert(
      typeof pair?.escaped === "string" && typeof pair.value === "string",
      "a fixed decode control is not a pair of strings",
    );
    const read = decode(pair.escaped);
    assert(
      read === pair.value,
      `the compiled decoder reads ${pair.escaped} as ${JSON.stringify(read)}, fixed ${JSON.stringify(pair.value)}`,
    );
    controls.push(pair.escaped);
  }
  for (const escaped of vectors.rejections) {
    assert(typeof escaped === "string", "a fixed refusal control is not a string");
    assert(
      decode(escaped) === null,
      `the compiled decoder accepts the fixed refusal control ${escaped}`,
    );
  }
  //: The three raw page queries the mounted route refuses, answered here by the compiled parser
  //: itself: two malformed escapes and one value outside the cursor's alphabet. The status and the
  //: declared code are recorded as the parser really answers them, and a case it decides differently
  //: is a failure rather than a pending observation.
  const rawStatuses = [
    ["bad_escape", "limit=%G1", 400, "invalid_request"],
    ["invalid_utf8", "cursor=%C3", 400, "invalid_request"],
    ["non_token_cursor", "cursor=A%20B", 400, "invalid_cursor"],
  ].map(([label, suffix, status, code]) => {
    const answered = parse(`${vectors.messagePath}?${suffix}`);
    assert(
      answered?.ok === false && answered.status === status && answered.code === code,
      `the compiled parser answers the ${label} page query with ${JSON.stringify(answered)}`,
    );
    return `${label}:${answered.status}:${answered.code}`;
  });
  return {
    decoder: COMPILED_DECODER_RELATIVE,
    sha256: moduleSha256,
    controls: controls.length,
    refusals: vectors.rejections.length,
    rawStatuses,
    parse,
    decode,
  };
}

//: The Python capture reuses the request builder of the accepted-contract test
//: module instead of describing the SDK's request a second time. It prints one JSON
//: record on stdout; its fixed fixture token and subject never reach the report.
function pythonCaptureScript(testsDirectory) {
  return [
    "import json",
    "import sys",
    `sys.path.insert(0, ${JSON.stringify(testsDirectory)})`,
    "import test_accepted_contract as harness",
    "",
    "def raw_components(target):",
    "    separator = target.find('?')",
    "    if separator < 0:",
    "        return []",
    "    pairs = []",
    "    for part in target[separator + 1:].split('&'):",
    "        name, _, value = part.partition('=')",
    "        pairs.append([name, value])",
    "    return pairs",
    "",
    "def capture(case):",
    "    recorded = harness.Recorder(",
    "        lambda request, index: harness._json_response(200, {'messages': [], 'nextCursor': None})",
    "    )",
    "    harness._run(harness._run_list_messages(recorded, case.limit, case.cursor))",
    "    request = recorded.only",
    "    target = request.url.raw_path.decode('ascii')",
    "    raw = raw_components(target)",
    "    return {",
    "        'case': case.case,",
    "        'method': request.method,",
    "        'target': target,",
    "        'bodyLength': len(request.content),",
    "        'headerNames': sorted({name.lower() for name in request.headers}),",
    "        'accept': request.headers.get('accept'),",
    "        'authorization': request.headers.get('authorization'),",
    "        'subject': request.headers.get('x-teekirol-subject'),",
    "        'contentType': request.headers.get('content-type'),",
    "        'rawComponents': raw,",
    "        'decoded': {name: harness.ADAPTER.decode_query_component(value) for name, value in raw},",
    "        'transportCalls': recorded.count,",
    "    }",
    "",
    "def refusals():",
    "    recorded = harness.Recorder()",
    "    refused = []",
    "    async def scenario():",
    "        async with harness._client(recorded) as client:",
    "            for kwargs in (",
    "                {'cursor': ''},",
    "                {'cursor': chr(0xD800)},",
    "                {'cursor': 7},",
    "                {'limit': 0},",
    "                {'limit': 101},",
    "                {'limit': 1.5},",
    "            ):",
    "                try:",
    "                    await client.list_messages(",
    "                        conversation_id=harness.CONVERSATION_ID, **kwargs",
    "                    )",
    "                except Exception:",
    "                    refused.append(sorted(kwargs))",
    "                    continue",
    "                raise SystemExit('an invalid page query reached the transport')",
    "    harness._run(scenario())",
    "    return {'cases': refused, 'transportCalls': len(recorded.requests)}",
    "",
    "print(json.dumps({",
    "    'fixture': {",
    "        'token': harness.TOKEN,",
    "        'subject': harness.SUBJECT,",
    "        'baseUrl': harness.BASE_URL,",
    "        'conversationId': harness.CONVERSATION_ID,",
    "    },",
    "    'captures': [capture(case) for case in harness.PREPARED_TARGETS],",
    "    'invalid': refusals(),",
    "    'referenceDecode': [list(pair) for pair in harness.ADAPTER.reference_decode_pairs()],",
    "    'referenceRejections': list(harness.ADAPTER.reference_decode_rejections()),",
    "}))",
  ].join("\n");
}

//: The Node capture consumes the same fixed fixture and the same four cases, records
//: exactly what its injected fetch receives, and counts the calls the client makes
//: before it refuses an invalid page query locally.
function nodeCaptureScript() {
  return [
    "import { ConversationsClient } from '@teekirol/conversations';",
    "const cases = JSON.parse(process.env.CONTRACT_CASES);",
    "const fixture = JSON.parse(process.env.CONTRACT_FIXTURE);",
    "const answer = async () => new Response(",
    "  JSON.stringify({ messages: [], nextCursor: null }),",
    "  { status: 200, headers: { 'content-type': 'application/json' } },",
    ");",
    "const captures = [];",
    "for (const one of cases) {",
    "  const seen = [];",
    "  const client = new ConversationsClient({",
    "    baseUrl: fixture.baseUrl,",
    "    token: fixture.token,",
    "    subject: fixture.subject,",
    "    fetch: async (url, init) => { seen.push({ url, ...init }); return answer(); },",
    "  });",
    "  const input = { conversationId: fixture.conversationId };",
    "  if (one.limit !== null) input.limit = one.limit;",
    "  if (one.cursor !== null) input.cursor = one.cursor;",
    "  await client.listMessages(input);",
    "  if (seen.length !== 1) throw new Error('one page read made ' + seen.length + ' fetch calls');",
    "  const request = seen[0];",
    "  if (!request.url.startsWith(fixture.baseUrl)) throw new Error('the captured url left the fixed origin');",
    "  captures.push({",
    "    case: one.case,",
    "    method: request.method,",
    "    target: request.url.slice(fixture.baseUrl.length),",
    "    bodyLength: request.body === undefined ? 0 : request.body.length,",
    "    headerNames: Object.keys(request.headers).sort(),",
    "    accept: request.headers.accept,",
    "    authorization: request.headers.authorization,",
    "    subject: request.headers['x-teekirol-subject'],",
    "    contentType: request.headers['content-type'],",
    "  });",
    "}",
    "const refused = [];",
    "let calls = 0;",
    "const guarded = new ConversationsClient({",
    "  baseUrl: fixture.baseUrl,",
    "  token: fixture.token,",
    "  subject: fixture.subject,",
    "  fetch: async () => { calls += 1; return answer(); },",
    "});",
    "for (const one of [",
    "  { cursor: '' },",
    "  { cursor: String.fromCharCode(0xD800) },",
    "  { cursor: 7 },",
    "  { limit: 0 },",
    "  { limit: 101 },",
    "  { limit: 1.5 },",
    "]) {",
    "  try {",
    "    await guarded.listMessages({ conversationId: fixture.conversationId, ...one });",
    "  } catch (error) {",
    "    refused.push({ keys: Object.keys(one), name: error.constructor.name });",
    "  }",
    "}",
    "console.log(JSON.stringify({ captures, invalid: { cases: refused, transportCalls: calls } }));",
  ].join("\n");
}

function parseCapture(result, label, host) {
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new host.HarnessError(`${label} did not print one JSON record: ${result.stdout.slice(0, 400)}`);
  }
}

/** Drive both installed clients once each and capture the bytes they dispatch. */
function captureBoth(options, vectors, host) {
  const { assert, run, state } = host;
  const cases = vectors.cases.map((entry) => ({
    case: entry.case,
    limit: entry.limit ?? null,
    cursor: entry.cursor ?? null,
  }));
  const python = parseCapture(
    run(options.sdkPython, ["-I", "-c", pythonCaptureScript(path.join(options.repo, TESTS_RELATIVE))], {
      exit: 0,
      cwd: state.work,
      env: { PYTHONPATH: "" },
    }),
    "the Python capture",
    host,
  );
  const fixture = python.fixture ?? {};
  for (const key of ["token", "subject", "baseUrl", "conversationId"]) {
    assert(
      typeof fixture[key] === "string" && fixture[key].length > 0,
      `the Python capture names no fixed ${key}`,
    );
  }
  assert(
    vectors.messagePath === `/v1/conversations/${fixture.conversationId}/messages`,
    "the fixture the Python client used is not the conversation the vectors fix",
  );
  const node = parseCapture(
    run(process.execPath, ["--input-type=module", "-e", nodeCaptureScript()], {
      exit: 0,
      cwd: options.consumer,
      env: {
        CONTRACT_CASES: JSON.stringify(cases),
        CONTRACT_FIXTURE: JSON.stringify(fixture),
      },
    }),
    "the Node capture",
    host,
  );
  assert(Array.isArray(python.captures), "the Python capture holds no captures");
  assert(Array.isArray(node.captures), "the Node capture holds no captures");
  return {
    python,
    node,
    fixture,
    expectedAuthorization: `Bearer ${fixture.token}`,
  };
}

/** Both captures against the fixed vectors, read by the compiled decoder. */
function compareTargets(captured, vectors, decoder, host) {
  const { assert } = host;
  const mounted = [];
  assert(
    captured.python.captures.length === vectors.cases.length,
    `the Python client dispatched ${captured.python.captures.length} page reads, ${vectors.cases.length} are fixed`,
  );
  assert(
    captured.node.captures.length === vectors.cases.length,
    `the Node client dispatched ${captured.node.captures.length} page reads, ${vectors.cases.length} are fixed`,
  );
  for (const [index, fixed] of vectors.cases.entries()) {
    const python = captured.python.captures[index];
    const node = captured.node.captures[index];
    assert(python.case === fixed.case, `Python capture ${index} is ${python.case}, fixed ${fixed.case}`);
    assert(node.case === fixed.case, `Node capture ${index} is ${node.case}, fixed ${fixed.case}`);
    for (const [language, one] of [
      ["Python", python],
      ["Node", node],
    ]) {
      assert(
        one.target === fixed.target,
        `the ${language} client sent ${one.target}, fixed ${fixed.target}`,
      );
      assert(one.method === "GET", `the ${language} ${fixed.case} method is ${one.method}`);
      assert(
        one.bodyLength === 0,
        `the ${language} ${fixed.case} request carries ${one.bodyLength} body bytes`,
      );
      assert(
        one.accept === "application/json",
        `the ${language} ${fixed.case} accept is ${JSON.stringify(one.accept)}`,
      );
      assert(
        (one.contentType ?? null) === null,
        `the ${language} ${fixed.case} page read declares ${one.contentType}`,
      );
      assert(
        one.authorization === captured.expectedAuthorization,
        `the ${language} ${fixed.case} authorization left the fixed bearer`,
      );
      assert(
        one.subject === captured.fixture.subject,
        `the ${language} ${fixed.case} subject left the fixed fixture`,
      );
      for (const name of ["accept", "authorization", "x-teekirol-subject"]) {
        assert(
          Array.isArray(one.headerNames) && one.headerNames.includes(name),
          `the ${language} ${fixed.case} request carries no ${name} header`,
        );
      }
      const read = {};
      for (const [rawName, rawValue] of rawComponents(one.target)) {
        const name = decoder.decode(rawName);
        const value = decoder.decode(rawValue);
        assert(
          name !== null && value !== null,
          `the compiled decoder refuses the ${language} ${fixed.case} query pair`,
        );
        assert(!Object.hasOwn(read, name), `the ${language} ${fixed.case} query repeats ${name}`);
        read[name] = value;
      }
      assert(
        same(sortedPairs(read), sortedPairs(fixed.decoded)),
        `the ${language} ${fixed.case} query reads as ${JSON.stringify(read)}, fixed ${JSON.stringify(fixed.decoded)}`,
      );
    }
    assert(
      same(sortedPairs(python.decoded), sortedPairs(fixed.decoded)),
      `the independent reference reading of ${fixed.case} is ${JSON.stringify(python.decoded)}`,
    );
    //: The contract fixes no cursor spelling, only that the value is opaque and
    //: decoded once. A cursor is therefore either text an issued token could be —
    //: base64url — or a wire-form scalar whose only fixed fact is how each client
    //: escaped it. The compiled parser must read the first kind back unchanged and
    //: refuse the second as the contract's own 400 `invalid_cursor`; the mounted
    //: store's refusal of that same non-token is what stays pending here.
    const cursor = fixed.decoded.cursor;
    const nonToken = typeof cursor === "string" && !TOKEN_SHAPED.test(cursor);
    const parsed = decoder.parse(fixed.target);
    if (nonToken) {
      assert(
        parsed?.ok === false && parsed.code === "invalid_cursor" && parsed.status === 400,
        `the compiled parser answers the non-token ${fixed.case} with ${JSON.stringify(parsed)}`,
      );
      mounted.push(fixed.case);
    } else {
      assert(
        parsed?.ok === true,
        `the compiled parser refuses ${fixed.case}: ${JSON.stringify(parsed)}`,
      );
      assert(
        parsed.query.limit === (fixed.limit ?? null),
        `the compiled parser reads ${fixed.case} limit as ${parsed.query.limit}, fixed ${fixed.limit ?? null}`,
      );
      assert(
        parsed.query.cursor === (cursor ?? null),
        `the compiled parser reads ${fixed.case} cursor as ${JSON.stringify(parsed.query.cursor)}, fixed ${JSON.stringify(cursor ?? null)}`,
      );
    }
    for (const field of ["method", "target", "bodyLength", "accept", "authorization", "subject"]) {
      assert(
        python[field] === node[field],
        `the two clients disagree on ${field} for ${fixed.case}`,
      );
    }
    assert(
      (python.contentType ?? null) === (node.contentType ?? null),
      `the two clients disagree on content-type for ${fixed.case}`,
    );
    assert(
      python.transportCalls === 1,
      `the Python ${fixed.case} capture made ${python.transportCalls} transport calls`,
    );
  }
  return { cases: vectors.cases.map((fixed) => fixed.case), mounted };
}

/** Both clients refuse every invalid page query without touching a transport. */
function compareRefusals(captured, host) {
  const { assert } = host;
  const expected = REFUSALS.map(([name]) => [name]);
  for (const [language, record] of [
    ["Python", captured.python.invalid],
    ["Node", captured.node.invalid],
  ]) {
    assert(record && Array.isArray(record.cases), `the ${language} capture records no refusals`);
    assert(
      record.transportCalls === 0,
      `the ${language} client sent ${record.transportCalls} request(s) for a refused page query`,
    );
    const seen = record.cases
      .map((entry) => (Array.isArray(entry) ? entry : entry?.keys))
      .sort((left, right) => (left.join() < right.join() ? -1 : 1));
    assert(
      same(seen, [...expected].sort((left, right) => (left.join() < right.join() ? -1 : 1))),
      `the ${language} client refused ${JSON.stringify(record.cases)}, expected ${JSON.stringify(expected)}`,
    );
  }
  for (const entry of captured.node.invalid.cases) {
    assert(
      entry.name === "ConversationsInputError",
      `the Node client refused a page query with ${entry.name}`,
    );
  }
  return expected;
}

/** Run the group: six read-only checks, then one report. */
export function contractGroup(options, host) {
  const { check, progress, state, HarnessError } = host;
  progress(`work root ${state.work}`);
  const need = (value, label) => {
    if (!value) throw new HarnessError(`${label}: unavailable because an earlier check failed`);
    return value;
  };
  const vectors = check("contract:vectors", () => contractVectors(state.source.commit, host));
  const installed = check("contract:installed-artifacts", () => installedArtifacts(options, host));
  const decoder = check("contract:compiled-decoder", () =>
    loadCompiledDecoder(
      options.compiledApi,
      options.repo,
      need(vectors, "the fixed vectors"),
      host,
    ),
  );
  //: The captures hold the fixture's bearer and subject, so this scope keeps them
  //: and the report receives only their case names and targets.
  let captured = null;
  const summary = check("contract:capture", () => {
    captured = captureBoth(options, need(vectors, "the fixed vectors"), host);
    return {
      cases: captured.python.captures.map((entry) => entry.case),
      fixture: {
        baseUrl: captured.fixture.baseUrl,
        conversationId: captured.fixture.conversationId,
      },
    };
  });
  const targets = check("contract:targets", () =>
    compareTargets(
      need(captured, "the captures"),
      need(vectors, "the fixed vectors"),
      need(decoder, "the compiled decoder"),
      host,
    ),
  );
  const refusals = check("contract:refusals", () =>
    compareRefusals(need(captured, "the captures"), host),
  );
  host.emit({
    pending: [...host.pending, ...CONTRACT_PENDING],
    inputs: {
      repo: options.repo,
      commit: options.sha,
      contractBlob: options.contractBlob,
      sdkPython: options.sdkPython,
      consumer: options.consumer,
      compiledApi: options.compiledApi,
    },
    source: host.sourceSummary(),
    vectors: vectors
      ? {
          group: vectors.payload.group,
          preparedTargets: vectors.cases.map((entry) => entry.case),
          contract: vectors.payload.contract,
          referenceDecode: vectors.decode.length,
          referenceRejections: vectors.rejections.length,
        }
      : null,
    installed: installed ?? null,
    decoder: decoder
      ? {
          module: decoder.decoder,
          sha256: decoder.sha256,
          controls: decoder.controls,
          refusals: decoder.refusals,
          rawStatuses: decoder.rawStatuses,
        }
      : null,
    captures: summary
      ? {
          fixture: summary.fixture,
          compared: targets ? targets.cases : null,
          mountedPending: targets ? targets.mounted : null,
          python: captured.python.captures.map((entry) => ({
            case: entry.case,
            target: entry.target,
            transportCalls: entry.transportCalls,
          })),
          node: captured.node.captures.map((entry) => ({ case: entry.case, target: entry.target })),
        }
      : null,
    refusals: refusals ?? null,
  });
}
