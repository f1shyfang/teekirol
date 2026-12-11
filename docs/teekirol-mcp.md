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

All four set `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true` and `openWorldHint: false`. The handlers implement these properties even if a host ignores annotations. Only tool capability is needed. The catalog is static. No resources, prompts, sampling, elicitation, tasks or change subscriptions are part of the workflow.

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

The host starts one process over pipes. Use UTF-8 JSON-RPC 2.0, one compact message per LF-delimited line, escaped newlines inside strings, and support fragmented reads and multiple messages per read. Stdout carries protocol frames only. Bound the incoming read buffer at 1 MiB. Close on overflow. Each successful application object fits within 4,096 UTF-8 bytes of compact JSON. Return it as `structuredContent` with one plain text content item containing equivalent compact JSON in the negotiated result encoding. No generated prose, timestamps, absolute paths, links to fetch or host-specific branches. Preserve request IDs and let the SDK handle protocol metadata. Compare the parsed application object across hosts.

Use one tool factory with the official TypeScript SDK's `serveStdio` entry. Support the 2025-11-25 `initialize` / `notifications/initialized` exchange and 2026-07-28 discovery/envelope negotiation. Verify the selected revision for each host, the tool catalog, and the result encoding. An incompatible negotiation ends the attempt. On cancellation of pending work, honor the negotiated cancellation mechanism and discard the pending result. Ignore late cancellation after a completed response. On stdin EOF, pipe failure, SIGINT or SIGTERM, stop reads, abort outstanding work, release listeners and exit promptly without replying after close. Retain no conversation or session data. [MCP architecture](https://modelcontextprotocol.io/docs/learn/architecture) · [Official TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)

| Condition | Required behavior |
| --- | --- |
| Undecodable frame, invalid JSON-RPC envelope | Keep uncorrelatable transport input out of tool handling. A fixed diagnostic and discard/close are permitted for an undecodable frame. For a correlatable invalid request, return the appropriate JSON-RPC error with a fixed message. |
| Unknown RPC method, malformed RPC parameters, unknown tool name | Return a protocol error. Use `-32601` for an unknown method and `-32602` for invalid parameters or an unknown tool. Omit error data and use fixed messages `Method not found` or `Invalid params`. Notifications receive no reply. |
| Known tool, object arguments outside its closed schema, including omitted required keys | Return a tool error with `isError: true` and one text item `INVALID_ARGUMENT`. Treat absent arguments as an empty object. Reject unknown keys even when the required key is valid. |
| Reviewed catalog record missing or invalid, unexpected handler failure | Return the same tool error shape with `CATALOG_UNAVAILABLE` or `INTERNAL_ERROR` respectively. Omit success fields and structured content on errors. |

Sanitize at the dispatch boundary, including validation and unknown-method/tool paths which execute before a handler. The SDK's default validation and tool lookup can include names, rejected values or exception messages. Never echo them or serialize stacks, environment, prompts or request bodies in errors or diagnostics. Stderr is silent on success. At most one fixed line per diagnostic class per process (`INVALID_FRAME`, `TRANSPORT_FAILURE`, `STARTUP_FAILURE`), then suppress repeats. A corrupt bundle detected before serving exits nonzero with `STARTUP_FAILURE`.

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

4. **Installed wire test.** Drive that independent process via actual pipes. Observe establishment, serverInfo name `@teekirol/mcp` and version `0.1.0`, `tools/list`, annotations and input/output schemas. Call both topics, the guide, both operations and the fixture. Compare outputs against the independent oracle and parse the text fallback. Repeat within one process and after restart. Exercise invalid enums, unknown keys, missing fields, malformed parameters, unknown methods/tools, undecodable frames, fragmented/coalesced messages and overflow. Assert bounded fixed errors and no echoed sentinel input in diagnostics or errors. Exercise cancellation (allow completion winning the race), a subsequent good call, EOF, broken pipe and shutdown signals, with a one-second exit deadline on EOF/signals. Test fault handling using test-only fault injection outside the distributed entry. In-process mocks may support unit checks only.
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

Independent review and corrections of this specification precede a separate implementation plan and its review. Any API-backed server, remote transport or real release requires a new scope, accepted API and applicable SDK revisions, and separately provisioned integration evidence. A successful offline preview qualifies only the documented local developer workflow.
