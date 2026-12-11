/**
 * Teekirol MCP developer preview — CLI lifecycle.
 *
 * Startup validates the four reviewed data files, then hands the process pipes
 * to the package transport and one `serveStdio` entry: the SDK owns the era
 * decision and the pinned `Server` instance, the transport owns admission,
 * validation, static subscription serving and the single serialized writer.
 *
 * The released executable takes no flags, environment overrides or data-file
 * arguments. `runCli` exposes source-level seams for tests only.
 */
import type { Readable, Writable } from 'node:stream';

import { Server } from '@modelcontextprotocol/server';
import type { CallToolResult, ListToolsResult, RequestId, Tool } from '@modelcontextprotocol/server';
import { process } from '@modelcontextprotocol/server/_shims';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import catalogData from '../data/catalog.json' with { type: 'json' };
import contractData from '../data/contracts/conversations-read-v1.json' with { type: 'json' };
import fixtureData from '../data/fixtures/empty-conversation.json' with { type: 'json' };
import provenanceData from '../data/provenance.json' with { type: 'json' };
import {
  createCatalog,
  parseCatalogData,
  type CatalogFiles,
  type ToolCatalog,
  type ToolDescriptor,
  type ToolErrorCode,
} from './tools.js';
import {
  createPipeTransport,
  SUPPORTED_REVISIONS,
  SERVER_IDENTITY,
  type DiagnosticCode,
  type TransportClock,
} from './transport.js';

/** The shipped reviewed records, validated before anything is read from stdin. */
const REVIEWED_RECORDS: CatalogFiles = {
  provenance: provenanceData,
  catalog: catalogData,
  contract: contractData,
  fixture: fixtureData,
};

const DEFAULT_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];

type CliDiagnostic = DiagnosticCode | 'STARTUP_FAILURE';

/** One fixed line per diagnostic class per process; stderr writes are best effort. */
function createDiagnostics(sink: Writable): (code: CliDiagnostic) => void {
  const emitted = new Set<CliDiagnostic>();
  return (code) => {
    if (emitted.has(code)) return;
    emitted.add(code);
    writeDiagnostic(sink, `${code}\n`);
  };
}

/**
 * Writes one fixed diagnostic line behind a one-shot guard for the stream error
 * a closing reader raises.
 *
 * Node reports a failed write through the stream's own `'error'` event after
 * `write` has already returned, so a `try`/`catch` around the call cannot take
 * it: with no listener attached, a diagnostic reader that closed surfaces as an
 * uncaught exception, a stack on stderr and a nonzero exit instead of the one
 * fixed line. Each write therefore carries its own guard, `once` removes it
 * when that event arrives, and a scheduled immediate removes it when the sink
 * reports the failure through the write callback alone or never settles at all.
 * A sink that stops draining is never waited on: the line is written once, the
 * listener and at most one immediate are the only handles it leaves, and
 * shutdown proceeds without them.
 */
function writeDiagnostic(sink: Writable, line: string): void {
  // A sink that already failed or ended cannot carry another line, and its
  // write-after-destroy error would arrive with no guard left to take it.
  if (sink.destroyed || sink.writableEnded) return;
  let removal: ReturnType<typeof setImmediate> | undefined;
  const settle = (): void => {
    sink.off('error', settle);
    if (removal === undefined) return;
    clearImmediate(removal);
    removal = undefined;
  };
  const rearm = (): void => {
    if (removal !== undefined) clearImmediate(removal);
    removal = setImmediate(settle);
  };
  sink.once('error', settle);
  rearm();
  try {
    sink.write(line, (error?: Error | null) => {
      if (error === undefined || error === null) {
        // A clean callback cannot be followed by this write's own error, so the
        // guard comes off now instead of one turn later.
        settle();
        return;
      }
      // Node emits that `'error'` right after this callback and the guard has
      // to outlive the emission, so it is re-armed for one more turn, dropping
      // any guard the failed write left attached.
      sink.off('error', settle);
      sink.once('error', settle);
      rearm();
    });
  } catch {
    // A sink that throws synchronously reports the same failure inline.
    settle();
  }
}

function toTool(descriptor: ToolDescriptor): Tool {
  return {
    name: descriptor.name,
    inputSchema: descriptor.inputSchema as Tool['inputSchema'],
    outputSchema: descriptor.outputSchema as Tool['outputSchema'],
    annotations: descriptor.annotations,
  };
}

function toolFailure(code: ToolErrorCode): CallToolResult {
  return { content: [{ type: 'text', text: code }], isError: true };
}

/**
 * Source-level seams for the server instance; the released executable passes
 * only the transport-backed request signal.
 */
export interface ServerSeams {
  /**
   * Local abort signal of the dispatched request `id`, from the transport.
   * It is aborted when a cancellation is admitted after dispatch.
   */
  readonly requestSignal?: (id: RequestId) => AbortSignal | undefined;
}

/**
 * One server instance for the era the SDK selected, with the fixed catalog and
 * `tools.listChanged: false` declared before any tool is registered.
 *
 * Handlers are synchronous and pure, so a dispatched request always produces
 * its correlated result. Cancellation still interrupts work that has not
 * started: the transport aborts its local request signal as soon as the notice
 * is admitted, each handler reads it on entry and skips the catalog work, the
 * SDK completes exactly once, and the transport suppresses that unsent reply
 * and releases the slot.
 */
export function createServer(catalog: ToolCatalog, seams: ServerSeams = {}): Server {
  const server = new Server(SERVER_IDENTITY, {
    capabilities: { tools: { listChanged: false } },
    supportedProtocolVersions: [...SUPPORTED_REVISIONS],
  });
  const descriptors = catalog.descriptors;
  const abandoned = (id: RequestId): boolean => seams.requestSignal?.(id)?.aborted === true;

  server.setRequestHandler('tools/list', (_request, ctx) => {
    // Cancelled before this call started: skip the descriptor projection. The
    // transport suppresses this completion, so it never reaches the wire.
    if (abandoned(ctx.mcpReq.id)) return { tools: [] } satisfies ListToolsResult;
    const result: ListToolsResult = { tools: descriptors.map(toTool) };
    return result;
  });

  server.setRequestHandler('tools/call', (request, ctx) => {
    // Cancelled before this call started: skip the catalog work and the output
    // projection. The transport suppresses this completion.
    if (abandoned(ctx.mcpReq.id)) return toolFailure('INTERNAL_ERROR');
    const name = typeof request.params?.name === 'string' ? request.params.name : '';
    const descriptor = descriptors.find((entry) => entry.name === name);
    if (descriptor === undefined) return toolFailure('INTERNAL_ERROR');
    const outcome = catalog.call(name, request.params?.arguments);
    if (!outcome.ok) {
      return outcome.reason === 'unknown-tool' ? toolFailure('INTERNAL_ERROR') : (outcome.result as CallToolResult);
    }
    const result = {
      content: outcome.result.content.map((item) => ({ type: 'text' as const, text: item.text })),
      structuredContent: outcome.result.structuredContent,
    } as CallToolResult;
    return server.projectCallToolResult(result, descriptor.outputSchema);
  });

  return server;
}

/** Startup injection seams; the released executable uses only the defaults. */
export interface CliSeams {
  readonly stdin?: Readable;
  readonly stdout?: Writable;
  readonly stderr?: Writable;
  readonly clock?: TransportClock;
  readonly signals?: readonly NodeJS.Signals[];
  readonly exit?: (code: number) => void;
  readonly records?: CatalogFiles;
}

export interface CliHandle {
  /** Closes the transport and the SDK entry; safe to call more than once. */
  readonly close: () => Promise<void>;
}

/**
 * Starts the preview server over the given pipes.
 *
 * A corrupt bundle or rejected reviewed data exits nonzero with a single
 * `STARTUP_FAILURE` line. EOF, signals and pipe failures tear the transport
 * down without a final write and leave no listeners or timers behind.
 */
export function runCli(seams: CliSeams = {}): CliHandle {
  const stdin = seams.stdin ?? process.stdin;
  const stdout = seams.stdout ?? process.stdout;
  const stderr = seams.stderr ?? process.stderr;
  const exit = seams.exit ?? ((code: number) => process.exit(code));
  const diagnose = createDiagnostics(stderr);
  // The released executable owns the real process pipes; an injected pair is a
  // source test that keeps its own event loop.
  const ownsProcessPipes = seams.stdin === undefined && seams.stdout === undefined;

  let catalog: ToolCatalog;
  try {
    catalog = createCatalog(parseCatalogData(seams.records ?? REVIEWED_RECORDS));
  } catch {
    diagnose('STARTUP_FAILURE');
    exit(1);
    return { close: async () => {} };
  }

  const transport = createPipeTransport({
    stdin,
    stdout,
    ...(seams.clock !== undefined && { clock: seams.clock }),
    onDiagnostic: diagnose,
    onClosed: () => {
      removeSignals();
      if (!ownsProcessPipes) return;
      // A peer that never reads leaves a write pending on the pipe handle,
      // which this platform will not destroy out from under the write, so the
      // preview leaves the loop instead of waiting for a drain that never comes.
      setImmediate(() => exit(0));
    },
  });

  const entry = serveStdio(
    () => createServer(catalog, { requestSignal: (id) => transport.requestSignal(id) }),
    {
      transport,
      onerror: () => {
        if (!transport.isClosed) diagnose('TRANSPORT_FAILURE');
      },
    },
  );

  const close = async (): Promise<void> => {
    await transport.close().catch(() => {});
    await entry.close().catch(() => {});
  };

  const registrations: NodeJS.Signals[] = [];

  function removeSignals(): void {
    for (const signal of registrations.splice(0, registrations.length)) process.off(signal, onSignal);
  }

  function onSignal(): void {
    removeSignals();
    try {
      stdin.pause();
      stdin.destroy();
    } catch {
      // The pipe may already be gone; shutdown continues regardless.
    }
    void close().finally(() => exit(0));
  }

  for (const signal of seams.signals ?? DEFAULT_SIGNALS) {
    process.on(signal, onSignal);
    registrations.push(signal);
  }

  return { close };
}

/**
 * Compile-time entry flag: `esbuild` substitutes it
 * (`--define:TEEKIROL_CLI_ENTRY=true`) for the shipped executable, so a direct
 * source import stays inert for tests and an npm `.bin` symlink needs no
 * `argv[1]`/`import.meta.url` comparison, which differ when Node resolves the
 * link to the `dist` target.
 */
declare const TEEKIROL_CLI_ENTRY: boolean | undefined;

if (typeof TEEKIROL_CLI_ENTRY !== 'undefined' && TEEKIROL_CLI_ENTRY) runCli();
