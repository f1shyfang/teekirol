import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';

import { AssistantClient, AssistantUnavailableError } from '../assistant.js';

for (const endpoint of ['turn', 'results'] as const) {
  test(`assistant ${endpoint} applies its deadline after response headers arrive`, async (t) => {
    let requestedPath: string | undefined;
    const server = createServer((request, response) => {
      requestedPath = request.url;
      request.resume();
      response.writeHead(200, { 'content-type': 'application/json' });
      response.flushHeaders();
      const finish = setTimeout(() => response.end('{}'), 1_000);
      response.once('close', () => clearTimeout(finish));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');

    const timeoutMs = 400;
    let receivedHeaders = false;
    const client = new AssistantClient({
      baseUrl: `http://127.0.0.1:${address.port}`, token: null, timeoutMs,
      async fetchImpl(input, init) {
        const response = await fetch(input, init);
        receivedHeaders = true;
        return response;
      },
    });
    const requestedAt = '2026-03-01T00:00:00.000Z';
    const channel = 'web_chat';
    const sender = { channel, address: 'chat-session-test' } as const;
    const call = endpoint === 'turn'
      ? client.turn({
          contractVersion: '1.0', companyId: 'company', caseId: 'case', messageId: 'message',
          channel, sender, text: 'Move my booking', requestedAt, actor: {}, case: {},
        })
      : client.results('turn', { observedAt: requestedAt, results: [], channel, sender });

    await assert.rejects(call, {
      name: AssistantUnavailableError.name,
      message: `the conversation service is unavailable: no response within ${timeoutMs}ms`,
    });
    assert.equal(receivedHeaders, true);
    assert.equal(requestedPath, endpoint === 'turn' ? '/v1/turns' : '/v1/turns/turn/results');
  });
}
