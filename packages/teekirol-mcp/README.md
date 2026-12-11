# Teekirol MCP developer preview

**Status: internal developer preview of `@teekirol/mcp` 0.1.0.** One locally installed Node 22
executable advertises four read-only tools and answers them from the reviewed records in `data/`.
It needs no network, credential, database or API access, and it retains no conversation state.

This package covers a local developer workflow only. It asserts no host acceptance: registering the
executable proves registration, and a client that lists the four tools has not yet called them.

## The four tools

The catalog is static. One `tools/list` returns these four in this order, each with object-root
`inputSchema` and `outputSchema` and with `readOnlyHint: true`, `destructiveHint: false`,
`idempotentHint: true`, `openWorldHint: false`.

| Tool | Arguments | Successful result |
| --- | --- | --- |
| `teekirol_find_docs` | `{"topic":"sdk"}` or `{"topic":"reads"}` | `topic`, the one guide record, `source` |
| `teekirol_read_doc` | `{"id":"sdk-read-quickstart"}` | `id`, `title`, the fixed excerpt, `source` |
| `teekirol_get_operation` | `{"operationId":"getConversation"}` or `{"operationId":"listMessages"}` | `operationId`, `method`, `path`, `parameters`, `bodyRule`, `scopes`, `responses`, `source` |
| `teekirol_read_fixture` | `{"fixtureId":"empty-conversation"}` | `fixtureId`, `mode: "synthetic"`, `operationId`, `status: 200`, `body`, `source` |

The developer workflow is the same in either client: find the docs for `reads`, read the guide
`sdk-read-quickstart`, inspect `getConversation`, inspect `listMessages`, then retrieve
`empty-conversation`. Every success carries the same application object twice, as `structuredContent`
and as one text item holding the equivalent compact JSON, and stays within 4,096 UTF-8 bytes.

The records are reviewed constants, not a live API. The two operation records project two preview GET
contracts (`bodyRule: "zero-bytes"`, `scopes: ["conversations:read"]`); the server never sends the
request. The fixture is a package-authored empty conversation, id
`00000000-0000-4000-8000-000000000001` created at `2025-01-01T00:00:00.000Z`, with `access: "empty"`,
`verificationState: "none"` and null `challenge`, `retrySubmissionId` and `handoff`. `source` in every
result repeats the pinned contract identity that ships in `data/provenance.json`.

## Install the artifact

The preview is distributed as an internal tarball. Install it into an empty prefix with the network
off, lifecycle scripts disabled and an empty cache, using absolute paths from your run:

```sh
sha256sum /abs/artifacts/teekirol-mcp-0.1.0.tgz

npm install --offline --ignore-scripts --no-audit --no-fund \
  --cache /abs/scratch/empty-cache --prefix /abs/scratch/consumer \
  /abs/artifacts/teekirol-mcp-0.1.0.tgz

ls -l /abs/scratch/consumer/node_modules/@teekirol/mcp/dist/main.mjs
```

The tarball packs four files: the executable `dist/main.mjs`, `data/provenance.json`, this README and
`THIRD_PARTY_NOTICES.txt`. The installed entry is mode 0755 with a `#!/usr/bin/env node` shebang, its
`bin` link is `node_modules/.bin/teekirol-mcp`, and the package declares no runtime dependency, no
workspace link, no postinstall step and no download.

## Guarded local usage

Launch the installed entry by absolute path, with Node by absolute path, with a cleared environment and
with only the three standard descriptors. The program takes no argument, flag, environment variable,
data path, credential or working-directory input:

```sh
/usr/bin/env -i /abs/node /abs/scratch/consumer/node_modules/@teekirol/mcp/dist/main.mjs
```

It speaks one UTF-8 JSON-RPC 2.0 message per LF-delimited line on stdin, writes protocol frames on
stdout, and keeps stderr silent unless it emits one fixed diagnostic line. A hand check that exercises
the legacy opening and one tool call:

```sh
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"local-check","version":"1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"teekirol_read_fixture","arguments":{"fixtureId":"empty-conversation"}}}' \
  | /usr/bin/env -i /abs/node /abs/scratch/consumer/node_modules/@teekirol/mcp/dist/main.mjs
```

The reply is two frames: the initialize result with revision `2025-11-25`, `tools.listChanged: false`
and server identity `@teekirol/mcp` 0.1.0, then the `id: 2` result whose `structuredContent` and text
item hold the fixture above. Closing stdin ends the process with status 0 and no stderr output.

## Protocol and rejection limits

Two revisions are served, in this order: `2026-07-28` (modern, per-request `_meta` envelope,
`server/discover`) and `2025-11-25` (legacy `initialize`). The catalog never changes, so
`tools.listChanged` is `false` in both eras and in discovery.

| Limit | Value | What happens |
| --- | --- | --- |
| Undecoded input | 1 MiB | overflow closes the connection instead of buffering |
| Admitted work | 8 queued requests plus 1 active | further lines stay undecoded and stdin is paused |
| Pending stdout | 2 MiB | a frame that cannot fit closes the connection without a final write |
| Write progress | 500 ms | no byte progress closes the transport, discards queued work and exits |
| Shutdown | 1 s | EOF, broken pipe, `SIGINT` and `SIGTERM` exit without a final write |
| Application object | 4,096 UTF-8 bytes | an over-budget result is refused, never truncated |

| Input | Answer |
| --- | --- |
| Unknown method | error `-32601`, message `Method not found` |
| Malformed RPC parameters, unknown tool name | error `-32602`, message `Invalid params` |
| Known tool, arguments outside its closed schema (missing, extra or wrong-typed keys) | tool result `isError: true` with the single text item `INVALID_ARGUMENT` |
| Reviewed record missing or invalid | tool result `isError: true`, `CATALOG_UNAVAILABLE` |
| Unexpected handler failure | tool result `isError: true`, `INTERNAL_ERROR` |
| Well-formed modern request for an unserved revision | error `-32022`, `Unsupported protocol version`, data `{requested, supported: ["2026-07-28","2025-11-25"]}` |
| Malformed modern metadata | error `-32602`, message `Invalid params`, no data |
| Undecodable frame | discarded, at most one `INVALID_FRAME` line on stderr |
| Corrupt bundle before serving | exit nonzero with one `STARTUP_FAILURE` line |

Notifications get no reply. Every diagnostic class writes at most one fixed line per process. Errors
carry no argument values, tool names, stacks, paths or environment. A `subscriptions/listen` request is
honored as an empty subscription: one acknowledgment notification, then the correlated graceful
completion, and no change events.

The process performs no file write, HTTP request, DNS lookup, database access, child launch or code
execution on behalf of a client, and it serves no resources, prompts, sampling, elicitation or tasks.

## Registration in a disposable profile

Use one disposable OS profile per client, each with its own fresh home and scratch project, and keep the
owner's settings and tokens outside it. Do not sign in to a client inside a copied or shared profile;
registration alone needs no account. Register the same absolute artifact in both:

```sh
# Disposable Codex profile
codex mcp add teekirol -- /usr/bin/env -i /abs/node /abs/scratch/consumer/node_modules/@teekirol/mcp/dist/main.mjs

# Separate disposable Claude Code profile and project
claude mcp add --scope local --transport stdio teekirol -- /usr/bin/env -i /abs/node /abs/scratch/consumer/node_modules/@teekirol/mcp/dist/main.mjs
```

Check the recognized version and `mcp add --help` of the client you are using before registering, and
treat a configuration listing as proof of registration only.

## Building from source

From the workspace root, with Node 22 and the pinned pnpm:

```sh
pnpm --filter @teekirol/mcp build
pnpm --filter @teekirol/mcp typecheck
pnpm --filter @teekirol/mcp test
```

`scripts/build.mjs` bundles `src/main.ts` into `dist/main.mjs` with the pinned esbuild: Node 22 ESM,
executable mode 0755, `TEEKIROL_CLI_ENTRY=true` compiled in, the four reviewed records and the SDK's
Node shim inlined, and no runtime dependency. It writes `dist/main.meta.json` next to the entry; the
manifest packs the entry only, so the metafile and every build input stay out of the tarball.

The build fails instead of shipping something it cannot account for. It requires every bundled input to
map to an audited package identity and license, refuses any external except a Node built-in, reviews
every dynamic load in the output, checks that the reviewed records and only those are compiled in, and
rejects a source map or an absolute build path. It then starts the exact candidate over a closed empty
stdin with an empty environment and requires a clean exit. `THIRD_PARTY_NOTICES.txt` carries the upstream
license text for each bundled package, including the SDK's inlined third-party source regions, and the
build verifies those texts against audited digests.

## Out of scope

API access, remote transports, authentication, persisted state, additional tools, packaging, publishing
and real-host acceptance belong to later, separately authorized work.
