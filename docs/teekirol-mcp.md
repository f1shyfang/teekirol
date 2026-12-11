# Teekirol MCP developer preview

**Status — proposed specification for independent review.** A developer using Codex or Claude Code can find the Conversations read guide, read its excerpt, inspect either preview GET operation, and retrieve a fixed empty conversation for a client test. Both hosts launch the same locally installed Node executable and receive the same four tools and application results. The package works offline from its first invocation.

## Ownership and source of truth

Teekirol owns the private workspace package `packages/teekirol-mcp`, package name `@teekirol/mcp`, executable `teekirol-mcp`, first artifact version `0.1.0`. The assigned base is `858313349af4d08369ee4e31d7a3ee91abf6d328`. Its workspace includes `packages/*`, pins pnpm 10.12.1, requires Node >=22 and uses strict TypeScript with NodeNext and ES2022. The v9 lockfile resolves TypeScript 5.9.3 and Turbo 2.11.13. Root Turbo tasks discover package build, typecheck and test scripts. This base contains neither the proposed server nor the candidate Conversations package.

The **source** field in every successful result is exactly this object. It identifies the contract consulted by the author of the guide, projection and fixture. The package owns those three derivatives. Only their reviewed contents ship. A new upstream revision requires a deliberate data change, independent comparison and a new artifact version.

```json
{
  "status": "curated-preview",
  "commit": "42809b39fc0c86ab066543eb8e69edec450745e2",
  "path": "packages/conversations/openapi/v1.yaml",
  "blob": "7b731571fd1c132d8cfd2bc4639ce26032336828",
  "sha256": "bc0d195864cf0c4ef929af6754e7bd1f97dfe8d5b8b5d6c8f0a3868c14c10c9d"
}
```

The pinned OpenAPI 3.1.0 document identifies the partner API as preview 0.1.0. Its paths and component references govern the projection. At the same commit, `packages/conversations/src/client.ts` exposes both read methods and `apps/api/src/conversations/read-service.ts` defines the pre-case state. The candidate acceptance README distinguishes installed-artifact checks from partially provisioned integration lanes. The Python preview at `c22a8eaedd57251a8eaa6b377d0aaf65e489e8c2` and the developer docs at PR #7 (`5a64c8de405611617439f0d3282313abcf83f8b6`) provide context only. Neither is imported, scraped or treated as an accepted API. [Candidate OpenAPI](https://github.com/f1shyfang/teekirol/blob/42809b39fc0c86ab066543eb8e69edec450745e2/packages/conversations/openapi/v1.yaml) · [Python preview](https://github.com/f1shyfang/teekirol/tree/c22a8eaedd57251a8eaa6b377d0aaf65e489e8c2/packages/conversations-python) · [Docs PR #7](https://github.com/f1shyfang/teekirol/pull/7)

## Tools and data

Publish exactly the following catalog in the order shown, in one `tools/list` response. Each tool advertises both `inputSchema` and `outputSchema`. In the table, braces denote JSON Schema objects with every named property required and `additionalProperties: false` at **every** nesting level. Alternatives are exact case-sensitive string enums. Each named output value below denotes its exact literal, object or array as specified here. Generate explicit property types and literal constraints for these fixed records. Arrays have the specified length, order and allowed items. Bind operation-specific values together as two closed alternatives. No optional arguments, defaults, coercion, free text, pagination or undocumented return fields.

| Tool | Input object | Successful output object |
| --- | --- | --- |
| `teekirol_find_docs` | `{topic: "sdk" \| "reads"}` | `{topic, documents: [guide], source}` |
| `teekirol_read_doc` | `{id: "sdk-read-quickstart"}` | `{id, title, excerpt, source}` |
| `teekirol_get_operation` | `{operationId: "getConversation" \| "listMessages"}` | `{operationId, method, path, parameters, bodyRule, scopes, responses, source}` |
| `teekirol_read_fixture` | `{fixtureId: "empty-conversation"}` | `{fixtureId, mode: "synthetic", operationId: "getConversation", status: 200, body, source}` |

All four set `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true` and `openWorldHint: false`. The handlers implement these properties even if a host ignores annotations. The catalog is static. Configure `capabilities.tools.listChanged: false` before registering the four tools. The SDK’s high-level registration defaults that field to true when unset. Advertise the explicit false value in legacy initialization and modern discovery. The preview publishes no catalog changes and serves no resources, prompts, sampling, elicitation or tasks.

Both topics return the same one-element array. The guide record contains exactly `id` (`sdk-read-quickstart`), `title` (`Conversations SDK read quickstart`) and `summary` (`Inspect two preview GET contracts and an empty conversation fixture.`). Echo the validated topic and IDs using catalog values. The read tool returns that title and the following exact single-paragraph excerpt as plain data, without the blockquote marker.

> The preview SDK exposes getConversation for conversation state and listMessages for a message page. Both GET requests carry zero body bytes. The empty-conversation fixture shows the seven fields of a synthetic getConversation success before a case is attached.

The tool package has no runtime inputs beyond MCP messages. In particular, it accepts no conversation identifiers, customer messages, identity proof, credentials, operator actions, user files, URLs, query expressions or shell commands. Bundle the excerpt as a literal. Never load instruction text from another worktree, a remote page, environment variables or a client's working directory. The process does no writes, HTTP, DNS, provider calls, database access, booking or code execution on behalf of callers.

### Operation projection

`method` is `GET`, `bodyRule` is `zero-bytes` and `scopes` is exactly `["conversations:read"]` on both records. These describe HTTP metadata. The MCP process never executes the request. Each `parameters` item has exactly `name`, `in` and boolean `required`. For both records the first two triples are (`conversationId`, `path`, true) and (`X-Teekirol-Subject`, `header`, true). Only the message-page record appends (`limit`, `query`, false) and (`cursor`, `query`, false), in that order.

| operationId | path | 200 schema | 400 response | 403 response |
| --- | --- | --- | --- | --- |
| `getConversation` | `/v1/conversations/{conversationId}` | `ConversationState` | `BadRequest` | `InsufficientScope` |
| `listMessages` | `/v1/conversations/{conversationId}/messages` | `MessagePage` | `BadRequestOrInvalidCursor` | `InsufficientScopeOrVerification` |

`responses` is a closed object with exactly the string keys `200`, `400`, `401`, `403`, `404`, `413`, `429` and `503`. The 200 value is the table entry prefixed with `#/components/schemas/`. All other values use `#/components/responses/`. Use the table entries for 400 and 403. The remaining component names are `InvalidCredential` (401), `NotFound` (404), `PayloadTooLarge` (413), `RateLimited` (429) and `TemporarilyUnavailable` (503). The projection exposes only these fields and identifiers. Source descriptions, auth examples and message bodies stay outside model context.

### Synthetic fixture

The fixed `body` is the JSON value below. Its ID and timestamp are package-authored constants. The outer `mode`, `status`, `operationId`, `fixtureId` and `source` travel with the body, so a consumer can identify the example and pass just `body` to a decoder. Retrieving it twice or from another process gives the same value. There is no fixture creation, reset or persistence.

```json
{
  "conversationId": "00000000-0000-4000-8000-000000000001",
  "createdAt": "2025-01-01T00:00:00.000Z",
  "access": "empty",
  "verificationState": "none",
  "challenge": null,
  "retrySubmissionId": null,
  "handoff": null
}
```

## Protocol and process behavior

The host starts one process over pipes. Use UTF-8 JSON-RPC 2.0, one compact message per LF-delimited line, escaped newlines inside strings, and support fragmented reads and multiple messages per read. Stdout carries protocol frames only. Bound the incoming read buffer at 1 MiB. Close on overflow. Each successful application object fits within 4,096 UTF-8 bytes of compact JSON. Return it as `structuredContent` with one plain text content item containing equivalent compact JSON in the negotiated result encoding. No generated prose, timestamps, absolute paths, links to fetch or host-specific branches. Preserve request IDs and use the SDK’s revision-specific encoding with the validation rules below. Compare the parsed application object across hosts.

Use one tool factory with `serveStdio`. The preview serves exactly two revisions in preference order, `2026-07-28` then `2025-11-25`. Set the factory's supported revisions explicitly. Each client gets the same application catalog through its own protocol opening. [MCP versioning](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning) · [MCP stdio binding](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio)

| Wire path | Required exchange |
| --- | --- |
| Legacy | The client sends `initialize` with `params.protocolVersion`. The server returns the supported legacy revision, server identity and capabilities. After `notifications/initialized`, serve requests under the selected revision for this process. |
| Modern | Validate each request's `params._meta`, including `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities`. Client identity is optional. Implement `server/discover` so a host can probe for modern revisions and capabilities. A supported inline tool request also works as the first message. No initialization handshake is needed. Check the version on subsequent requests even after successful discovery or a tool call. |
| Unsupported revision in a well-formed modern envelope | Reply to that request ID with code `-32022`, message `Unsupported protocol version` and exactly `error.data = {requested, supported}`. Copy only the validated ten ASCII bytes of the requested revision (`YYYY-MM-DD` date form). The preview's ordered list is `["2026-07-28","2025-11-25"]`. Leave the process available for a retry with a fresh ID and supported modern revision. |
| Malformed modern metadata | Missing required envelope members, wrong types and malformed revision strings on modern requests return `-32602`, fixed message `Invalid params` and no data. Drop malformed notifications without replying. A normal legacy initialize without modern metadata still opens the legacy path. |

**SDK compatibility.** In the 2.5.0 tarball, `dist/stdio.mjs` classifies opening envelopes and constructs the opening `-32022` using only `SUPPORTED_MODERN_PROTOCOL_VERSIONS`, exactly `["2026-07-28"]`. Modern discovery likewise advertises only modern revisions in `supportedVersions`. The legacy SDK default list starts with `2025-11-25`, then `2025-06-18`, `2025-03-26`, `2024-11-05`, `2024-10-07`. Only its first entry is in this preview. At opening the SDK recognizes a claim by the presence of the version key. It accepts any string as the revision and returns detailed invalid-params errors for malformed claimed envelopes. An absent key can take its no-claim legacy path. The adapter must recognize a modern discovery request or modern-only metadata missing the version and reject it before that fallback. Once pinned, it routes ordinary messages to the instance. The package adapter must enforce date form and membership on **each** modern request, normalize malformed metadata, and supply the two-version error list above even where stock stdio supplies only one. Keep discovery's modern-only list intact. Verify these differences on the installed wire. [Pinned server distribution](https://registry.npmjs.org/@modelcontextprotocol/server/-/server-2.5.0.tgz) · [Official TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)

**Flow control.** The SDK's read-buffer limit bounds undecoded bytes. Its `serveStdio` pump queues decoded messages in an array, channel delivery can return before a handler finishes, and the stock writable waits on drain per send. Use a package-owned pipe transport passed as `serveStdio(factory, {transport})`, with admission before SDK delivery and one writer for all protocol frames. Enforce these per-process limits:

- Hold at most eight decoded requests waiting for dispatch and one dispatched request through handler completion and write completion. Serve requests FIFO, one whole response at a time. Track completion by correlated response/cancellation, including adapter-generated errors. Never count return from `onmessage` as completion. Bound control-message delivery as well, so notifications cannot accumulate inside the SDK pump.
- Bound all pending serialized stdout bytes to 2 MiB, including the writer's current frame and any Node writable buffer. Reserve the full frame budget before writing, allow only one write at a time, and release it after the write callback and any required drain. Close on a frame that cannot fit. A catalog reply must fit with a supported request ID. Count the 1 MiB raw-input limit separately.
- At capacity stop decoding further lines and pause stdin. Resume when a slot opens. A stalled write stops new dispatch. If the write makes no progress for 500 ms, close the transport, discard queued work and exit without a final write. Use a timer independent of stdout. A normally draining host receives exactly one correlated result per completed request in arrival order.
- Consume cancellation notifications within the bounded input window. Remove a queued target or abort and suppress an active target's unsent result, releasing its slot only once work has stopped. Bytes already committed to a write can win the race. Ignore completed IDs. On observed stdin EOF, pipe failure, SIGINT or SIGTERM, stop admission, abort work, reject pending writes, discard buffers, clear timers/listeners and exit without waiting for drain. The stall deadline also bounds cleanup when paused reads delay EOF observation. Retain no conversation state.

**Modern stdio subscriptions.** A client can send `subscriptions/listen` even though the catalog is static. In SDK 2.5.0, `serveStdio` intercepts this method before the registered server handles it. Its `StdioListenRouter` stores even an empty honored filter by request ID and emits an acknowledgment. It keeps that entry until cancellation or teardown. Handle the listen in the package transport before forwarding anything to this router, so the SDK creates zero subscription entries. Apply the same era selection, per-request envelope validation, version retry rules and FIFO admission as for other modern requests, including when listen opens the connection. Require a valid `params.notifications` subscription filter. A malformed filter gets the fixed invalid-params response. [Published SDK 2.5.0 source](https://registry.npmjs.org/@modelcontextprotocol/server/-/server-2.5.0.tgz)

Every valid filter has an empty honored subset here. The adapter holds only the current listen ID and write phase in the single active slot. Through the bounded writer, acknowledge the empty subset and immediately end that subscription gracefully. For request ID 7 these are the two successive UTF-8 JSON-RPC lines. Preserve the original ID’s type and value in each indicated position. [MCP subscriptions and graceful closure](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/subscriptions) · [Stdio binding](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio)

```jsonl
{"jsonrpc":"2.0","method":"notifications/subscriptions/acknowledged","params":{"notifications":{},"_meta":{"io.modelcontextprotocol/subscriptionId":7}}}
{"jsonrpc":"2.0","id":7,"result":{"resultType":"complete","_meta":{"io.modelcontextprotocol/subscriptionId":7,"io.modelcontextprotocol/serverInfo":{"name":"@teekirol/mcp","version":"0.1.0"}}}}
```

The acknowledgment is a notification. Only the second frame completes the request. After its write finishes and any required drain completes, clear the listen state, release the dispatch slot and serve the next request on the same pipes. No change events or client cancellation are needed. If cancellation wins before completion, suppress unsent frames and release the slot under the ordinary cancellation rules. Apply the same byte budget, stalled-write deadline and EOF/signal cleanup to both frames. Retain no listeners or subscription records after any terminal path.

| Condition | Required behavior |
| --- | --- |
| Undecodable frame, invalid JSON-RPC envelope | Keep uncorrelatable transport input out of tool handling. A fixed diagnostic and discard/close are permitted for an undecodable frame. For a correlatable invalid request, return the appropriate JSON-RPC error with a fixed message. |
| Unknown RPC method, malformed RPC parameters, unknown tool name | Return a protocol error. Use `-32601` for an unknown method and `-32602` for invalid parameters or an unknown tool. Omit error data and use fixed messages `Method not found` or `Invalid params`. Notifications receive no reply. |
| Known tool, object arguments outside its closed schema, including omitted required keys | Return a tool error with `isError: true` and one text item `INVALID_ARGUMENT`. Treat absent arguments as an empty object. Reject unknown keys even when the required key is valid. |
| Reviewed catalog record missing or invalid, unexpected handler failure | Return the same tool error shape with `CATALOG_UNAVAILABLE` or `INTERNAL_ERROR` respectively. Omit success fields and structured content on errors. |

Sanitize at the dispatch boundary, including validation and unknown-method/tool paths which execute before a handler. The SDK's default validation and tool lookup can include names, rejected values or exception messages. Only the version-mismatch response carries the validated revision and supported list specified above. Keep raw arguments, validation details, stacks, environment, prompts and request bodies out of every error and diagnostic. Stderr is silent on success. At most one fixed line per diagnostic class per process (`INVALID_FRAME`, `TRANSPORT_FAILURE`, `STARTUP_FAILURE`), then suppress repeats. A corrupt bundle detected before serving exits nonzero with `STARTUP_FAILURE`.

## Package and distribution

Within `packages/teekirol-mcp/`, keep the CLI lifecycle in `src/main.ts` and the registry and schemas in `src/tools.ts`. The reviewed source data lives in `data/catalog.json`, `data/contracts/conversations-read-v1.json`, `data/fixtures/empty-conversation.json` and `data/provenance.json`. The package owns `package.json`, `tsconfig.json`, `scripts/build.mjs`, `test/stdio.test.mjs`, `README.md` and `THIRD_PARTY_NOTICES.txt`. The workspace lockfile records build dependencies. Use the normal package-level build, typecheck and test tasks. Main application routes, APIs, Python wheels and other workspace packages are outside the distribution.

Pin `@modelcontextprotocol/server@2.5.0` for the bundle and `@modelcontextprotocol/client@2.5.0` for tests only. The published server declares Node >=20, Apache-2.0, an ESM `./stdio` export, `@modelcontextprotocol/core@2.5.0` and Zod ^4.2.0. Its shipped stdio source supports both protocol openings, an explicit read buffer limit and EOF cleanup. Use `zod@4.2.1` for strict schemas and `esbuild@0.28.2` from the base lock for bundling. The base's Zod 3.25.76 does not satisfy this SDK. Verify lock integrity for every dependency, including the server tarball's published SRI `sha512-+dFfxiExDbgLF9rvHgEHbgXUwtl2aGjHNcnPZpnlakm8CSqGj6a47tOJhHAvyk2dwiwZurvtszEtmfrfn3iI5g==`. Engine and source compatibility qualify the choice for implementation. Host interoperability requires the evidence below. [Server package metadata](https://registry.npmjs.org/@modelcontextprotocol%2fserver/2.5.0) · [Client package metadata](https://registry.npmjs.org/@modelcontextprotocol%2fclient/2.5.0)

The versioned npm tarball contains `dist/main.mjs` (Node shebang and executable bin entry), compiled-in reviewed data, package metadata, README, provenance, and third-party notices. Include package names, versions, applicable copyright, license texts and upstream NOTICE contents for all code actually bundled, including transitives. Audit the bundler manifest against this inventory and the packed file list. Build-only dependencies can be devDependencies. The installed runtime has zero external npm dependencies, workspace links, postinstall steps or network downloads. Absolute Node and entry paths allow both clients to launch the same bytes independent of PATH, cwd and package manager. Distribution is an internal tarball.

## Acceptance evidence

Report each gate separately with pass, fail, blocked (named missing prerequisite), or unrun. These are release criteria for the implementation. This specification records no passing server or host run.

1. **Contract and content review.** From a read-only source checkout, resolve the exact commit and path to the blob above and SHA-256 its raw Git bytes. Parse the OpenAPI independently of package code, resolve parameter references, compare both operations' method/path, ordered parameters, extensions and complete status/reference maps. Validate the installed fixture body with an independent OpenAPI 3.1-compatible validator against the resolved 200 schema, including UUID and timestamp constraints. Compare every literal and explicit null to the pinned example in this specification and the pre-case type in the pinned service. Assert exact catalog/excerpt and provenance parity, closed schemas at every level and the 4 KiB limit. Review every model-visible byte. A snapshot generated by the server alone cannot establish source parity.
2. **Build and pack.** With Node 22 and pnpm 10.12.1, provision the exact lockfile contents into a scratch store, then enforce egress denial and run `pnpm install --offline --frozen-lockfile`. An incomplete store must fail clearly. Run the package build, typecheck and test tasks and record root `pnpm verify` independently. In the package directory use `pnpm pack --pack-destination /abs/artifacts`. Hash the resulting tarball and installed entry. Inspect packed manifests, notices, file allowlist and absence of source-tree dependencies.
3. **External consumer.** In an empty directory outside all workspaces, with clean home, empty npm cache, no parent node_modules, cleared NODE_PATH and NODE_OPTIONS, and enforced egress denial, run the following against the verified artifact. Use absolute paths from the run. Inspect the installed bin target and spawn a fresh process using absolute Node and entry paths, with a minimal secret-free environment. Mount only required runtime/artifact files read-only during execution, with no writable cwd, API, DB, agent tools, credentials or fixture host available. Check the installed process makes zero outbound connections, file writes or child launches using OS-level observation. Retain enforcement and observation evidence.

   ```sh
   npm install --offline --ignore-scripts --no-audit --no-fund \
     --cache /abs/scratch/empty-cache --prefix /abs/scratch/consumer \
     /abs/artifacts/teekirol-mcp-0.1.0.tgz
   ```

4. **Installed wire tests.** Use actual pipes to the installed executable. Record the process identity for each lane and retain correlated wire results.

   - **Legacy process.** Request `2025-11-25` in initialize, verify the returned revision, serverInfo name `@teekirol/mcp`, version `0.1.0` and tool capability with `listChanged: false`, then send initialized. List tools and call both topics, the guide, both operations and the fixture.
   - **Modern process.** Send `server/discover` with the modern envelope, verify `supportedVersions: ["2026-07-28"]`, tool capability with `listChanged: false` and server identity in result metadata. Send the same catalog and tool requests with fresh per-request metadata and check the modern result encoding. Compare both eras' schemas, annotations, parsed text and application objects with the independent oracle. Repeat a call after restarting with a supported inline request as the opening.
   - **Modern listen process.** On fresh installed pipes, send a single valid modern `subscriptions/listen` as the opening request with `notifications: {"toolsListChanged":true}`. Follow it with modern `server/discover`, `tools/list` and a `teekirol_read_fixture` call for `empty-conversation`, using distinct request IDs. Keep reading stdout and send no cancellation. Within a finite harness deadline, require the empty-filter acknowledgment first, then the correlated graceful completion with matching subscription and server metadata, then the three successful responses in order on the same PID. Verify the false change flag, the four tools and the pinned synthetic body. Expect no change event or duplicate completion, including at normal EOF. Inspect adapter accounting separately to confirm zero retained subscriptions and a free slot after completion.
   - **Version retry process.** Open with a well-formed discovery request claiming `2027-01-01`. Assert the exact code, fixed message and exactly the two data fields specified above, including the order of the supported array. Retry discovery at `2026-07-28`, then list and call a tool, on the same PID and pipes. Repeat the unsupported/supported pair on ordinary tool requests after the connection is pinned. A separate malformed case (missing capabilities, non-string or non-date revision) must produce the fixed invalid-params response and never disclose the rejected value. Verify the tool receives only admitted calls.
   - **Bounded ordinary slow reader.** With real pipes of known capacity, pipeline up to 64 valid catalog requests with distinct small integer IDs. Choose a pipe capacity below their aggregate reply bytes. Pause the reader long enough to observe a pending write, resume within 500 ms and drain all replies. Check FIFO IDs, exact count, intact framing, no unexpected diagnostics and a subsequent fixture call. In a fresh process leave the reader paused, observe the stalled write and verify exit within one second without reading another byte. Keep stdin writes nonblocking with a finite test deadline. Confirm admission and byte limits through adapter accounting tests plus external pipe/write observations on the installed process. The slow-reader workload uses only ordinary read requests.
   - **Lifecycle and failures.** Cover invalid enums, extra keys, missing fields, malformed parameters, unknown methods/tools, undecodable frames, fragmented/coalesced messages and read-buffer overflow. Assert fixed bounded errors and diagnostics. Exercise pending and late cancellation, a subsequent good call, EOF, broken pipe and shutdown signals. Require exit within one second of EOF/signals, including with queued work. Exercise internal failures through test-only fault injection outside the distributed entry. Mocks count as unit evidence only.

5. **Actual host discovery.** Use two opt-in disposable OS profiles with separate empty homes and scratch projects. Keep the owner's settings and credentials outside their mounts. Verify each installed CLI's version and help before registration. Register the same absolute artifact through a fixed system launcher that clears child environment (example below). Preserve process-level egress denial and read-only mounts for the MCP child even when its host needs model-service access. Use OS containment that survives exec. Any required client sign-in, host network or tool approval is separately provisioned in the disposable profile. Never copy tokens into the server environment, commands, config under version control, or evidence.

   ```sh
   # In the disposable Codex profile
   codex mcp add teekirol -- /usr/bin/env -i /abs/node /abs/scratch/consumer/node_modules/@teekirol/mcp/dist/main.mjs

   # In the disposable Claude Code profile and project
   claude mcp add --scope local --transport stdio teekirol -- /usr/bin/env -i /abs/node /abs/scratch/consumer/node_modules/@teekirol/mcp/dist/main.mjs
   ```

   Start each real host in its profile. Inspect active discovery through its MCP UI or trace and verify all four advertised tools from a fresh launch. A config-list entry proves registration only. Codex registration syntax was checked against local help. The Claude command follows its documented syntax and still requires installed-version verification. [Codex CLI MCP guide](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) · [Claude Code MCP guide](https://code.claude.com/docs/en/mcp)

6. **Actual host invocation.** In each host use the same developer request: “Use the Teekirol tools to find docs for reads, read the SDK guide, inspect getConversation and listMessages, then retrieve empty-conversation.” Capture host-originated tool-call events, arguments and returned application payloads for all five calls. Match each with that installed server's request/response and the independent wire oracle. Compare structured values or parsed equivalent text across hosts. Client display labels and JSON-RPC IDs may differ. Record provider access as a host prerequisite only. Assistant prose, mock transports, configuration listings and discovery traces alone cannot satisfy this gate.
7. **Provenance and release boundary.** Record tested Git SHA, package version, lockfile and artifact digests, installed entry path/hash, contract commit/blob/digest, fixture ID, OS, Node/pnpm/npm/SDK and both CLI versions, exact build/install/launch commands, observed protocol revision where visible, and bounded redacted evidence per gate. Remove scratch profiles after evidence collection. At specification time this shell exposed Node 26.13.1, npm 11.20.0 and Codex CLI 0.174.0. Claude Code, pnpm and Corepack were absent from PATH. Node 22 provisioning, isolated host authorization and actual calls are unverified. None of these prerequisites blocks independent specification review.

**Planning base.** The reviewed comparison from the assigned base to live main `d87f08437e6f1854f4a5189ccd84fbddd6aafbfd` contains four web documentation changes. It adds `apps/web/app/lib/conversations-docs/content.ts`, `apps/web/app/routes/docs.conversations.tsx` and `apps/web/app/styles/conversations-docs.css`, and adds the documentation link in `apps/web/app/routes/_index.tsx`. Refresh the planning base against that commit after this spec's independent review, rechecking the delta if main moves again. Preserve this spec's review ancestry and the curated Conversations source pin. Offline install, child-process containment, Node 22/pnpm provisioning, disposable real-client access and the five host-originated calls per CLI remain outstanding runtime gates.

Independent review and corrections of this specification precede a separate implementation plan and its review. Any API-backed server, remote transport or real release requires a new scope, accepted API and applicable SDK revisions, and separately provisioned integration evidence. A successful offline preview qualifies only the documented local developer workflow.
