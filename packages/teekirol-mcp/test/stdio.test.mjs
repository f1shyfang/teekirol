/**
 * Compiled-process tests for the Teekirol MCP developer preview.
 *
 * These cases launch the provisional built executable (`dist/main.mjs`) as a
 * real child process and speak to it through the pinned
 * `@modelcontextprotocol/client` 2.5.0 with its `StdioClientTransport`. Nothing
 * here reaches into package internals: every assertion is a public wire or
 * process observation, and the released entry takes no flag or environment
 * override.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const entry = join(packageRoot, 'dist', 'main.mjs');

const MODERN_REVISION = '2026-07-28';
const TOOL_NAMES = [
  'teekirol_find_docs',
  'teekirol_read_doc',
  'teekirol_get_operation',
  'teekirol_read_fixture',
];
const PROTOCOL_VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';
const ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** The catalog the legacy case observed, for cross-era comparison. */
let legacyCatalog;

function startTransport() {
  const stdio = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    cwd: packageRoot,
    stderr: 'pipe',
  });
  const chunks = [];
  stdio.stderr?.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
  return { stdio, stderr: () => Buffer.concat(chunks).toString('utf8') };
}

function assertCatalog(tools) {
  assert.deepEqual(
    tools.map((tool) => tool.name),
    TOOL_NAMES,
    'exactly the four curated descriptors, in catalog order',
  );
  for (const tool of tools) {
    assert.deepEqual(tool.annotations, ANNOTATIONS, `${tool.name} annotations`);
    assert.equal(tool.inputSchema?.type, 'object', `${tool.name} advertises an input schema`);
    assert.equal(tool.outputSchema?.type, 'object', `${tool.name} advertises an output schema`);
  }
}

function assertFixtureResult(result) {
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.fixtureId, 'empty-conversation');
  assert.equal(result.structuredContent.mode, 'synthetic');
  assert.equal(result.structuredContent.body.access, 'empty');
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, 'text');
  const text = result.content[0].text;
  assert.equal(text.includes('\n'), false, 'one compact text item');
  assert.deepEqual(JSON.parse(text), result.structuredContent, 'text and structuredContent agree');
  assert.equal(text, JSON.stringify(JSON.parse(text)), 'the text encoding is compact');
  assert.ok(Buffer.byteLength(text, 'utf8') <= 4096, 'the application object fits 4 KiB');
}

async function assertShutdown(client, stdio, stderr) {
  const pid = stdio.pid;
  await client.close();
  assert.equal(stderr(), '', 'stderr stays silent on a clean lifecycle');
  assert.throws(
    () => process.kill(pid, 0),
    { code: 'ESRCH' },
    'the child process is gone after shutdown',
  );
}

test('legacy stdio session serves identity, catalog and application results', { timeout: 30000 }, async () => {
  const { stdio, stderr } = startTransport();
  const client = new Client(
    { name: 'teekirol-legacy-test', version: '1.0.0' },
    { versionNegotiation: { mode: 'legacy' } },
  );
  try {
    await client.connect(stdio);

    const pid = stdio.pid;
    assert.equal(Number.isInteger(pid) && pid > 0, true, 'the transport reports a real PID');
    process.kill(pid, 0);
    assert.equal(client.getProtocolEra(), 'legacy');
    assert.equal(client.getNegotiatedProtocolVersion(), '2025-11-25');
    assert.deepEqual(client.getServerVersion(), { name: '@teekirol/mcp', version: '0.1.0' });
    assert.equal(client.getServerCapabilities().tools.listChanged, false);

    const { tools } = await client.listTools();
    assertCatalog(tools);
    legacyCatalog = tools;

    const fixture = await client.callTool({
      name: 'teekirol_read_fixture',
      arguments: { fixtureId: 'empty-conversation' },
    });
    assertFixtureResult(fixture);

    const docs = await client.callTool({
      name: 'teekirol_find_docs',
      arguments: { topic: 'reads' },
    });
    assert.equal(docs.structuredContent.topic, 'reads');
    assert.deepEqual(JSON.parse(docs.content[0].text), docs.structuredContent);

    await assertShutdown(client, stdio, stderr);
  } finally {
    await client.close().catch(() => {});
  }
});

test('modern stdio session pins 2026-07-28 and serves the same catalog', { timeout: 30000 }, async () => {
  const { stdio, stderr } = startTransport();
  const client = new Client(
    { name: 'teekirol-modern-test', version: '1.0.0' },
    { versionNegotiation: { mode: { pin: MODERN_REVISION } } },
  );
  try {
    await client.connect(stdio);

    const pid = stdio.pid;
    assert.equal(Number.isInteger(pid) && pid > 0, true, 'the transport reports a real PID');
    process.kill(pid, 0);
    assert.equal(client.getProtocolEra(), 'modern');
    assert.equal(client.getNegotiatedProtocolVersion(), MODERN_REVISION);
    assert.deepEqual(client.getDiscoverResult().supportedVersions, [MODERN_REVISION]);
    assert.deepEqual(client.getServerVersion(), { name: '@teekirol/mcp', version: '0.1.0' });
    assert.equal(client.getServerCapabilities().tools.listChanged, false);

    const { tools } = await client.listTools();
    assertCatalog(tools);
    assert.ok(legacyCatalog !== undefined, 'the legacy case ran first');
    assert.deepEqual(tools, legacyCatalog, 'both eras advertise identical descriptors');

    const fixture = await client.callTool({
      name: 'teekirol_read_fixture',
      arguments: { fixtureId: 'empty-conversation' },
    });
    assertFixtureResult(fixture);

    const operation = await client.callTool({
      name: 'teekirol_get_operation',
      arguments: { operationId: 'listMessages' },
    });
    assert.equal(operation.structuredContent.method, 'GET');
    assert.deepEqual(JSON.parse(operation.content[0].text), operation.structuredContent);

    await assertShutdown(client, stdio, stderr);
  } finally {
    await client.close().catch(() => {});
  }
});

test('a closed stdout reader gets one fixed diagnostic and a clean exit', { timeout: 30000 }, async () => {
  const child = spawn(process.execPath, [entry], {
    cwd: packageRoot,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const chunks = [];
  child.stderr.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
  child.stdin.on('error', () => {});
  const closed = once(child, 'close');

  // Nothing is written yet, so the first protocol write is the one that fails,
  // and it fails the way real Node reports it: the write callback sees EPIPE
  // before the stream emits its own 'error' event.
  child.stdout.destroy();
  await once(child.stdout, 'close');

  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {
        _meta: {
          [PROTOCOL_VERSION_KEY]: MODERN_REVISION,
          [CLIENT_CAPABILITIES_KEY]: {},
        },
      },
    })}\n`,
  );

  const [code, signal] = await closed;
  assert.equal(signal, null, 'no signal ends the process');
  assert.equal(code, 0, 'a broken stdout is one clean shutdown, not an unhandled error');
  assert.equal(
    Buffer.concat(chunks).toString('utf8'),
    'TRANSPORT_FAILURE\n',
    'exactly one fixed diagnostic line and no stack',
  );
});
