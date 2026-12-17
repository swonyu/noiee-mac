import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createChatServer } from '../app/server.mjs';
import { chatRunDigest } from '../app/chat-runs.mjs';

export const model = 'fixture-model';
export const sample = 'A paper kite needs a tail for stability.';
const rows = [
  {
    key: model,
    type: 'llm',
    display_name: 'Example Model',
    loaded_instances: [{ id: model, config: { context_length: 32768 } }],
    capabilities: { vision: true },
  },
];

// These tests never start a model or read model configuration from the machine.
export async function mockModel(mode = 'ok') {
  const requests = [];
  const service = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    requests.push({ path: req.url, method: req.method, body, headers: req.headers });
    if (req.url === '/api/v1/models') {
      if (mode === 'redirect') {
        res.writeHead(302, { Location: '/not-allowed' });
        return res.end();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: mode === 'ambiguous' ? [...rows, ...rows] : rows }));
    }
    if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
      res.writeHead(404);
      return res.end();
    }
    if (mode === 'failure') {
      res.writeHead(503);
      return res.end('Ignored response body');
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const event = (delta, finish_reason = null) =>
      res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    event({ role: 'assistant', content: sample.slice(0, 12) });
    if (mode === 'pending') return;
    event({ content: sample.slice(12) });
    if (mode !== 'incomplete' && mode !== 'incomplete-open') event({}, 'stop');
    if (mode === 'complete-open' || mode === 'incomplete-open') {
      res.write(mode === 'complete-open' ? 'data: [DONE]\n\n' : 'data: [DONE]\r\r');
      return;
    }
    res.end('data: [DONE]\n\n');
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  return {
    requests,
    origin: 'http://127.0.0.1:' + service.address().port,
    close() {
      service.closeAllConnections();
      service.close();
    },
  };
}

export async function fixture(t, mode = 'ok') {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'noiee-test-')));
  const upstream = mode === 'offline' ? null : await mockModel(mode);
  const session = randomBytes(32).toString('hex');
  const config = { directory, session, modelOrigin: upstream?.origin };
  const app = createChatServer(config);
  const base = 'http://127.0.0.1:' + (await app.listen());
  t.after(async () => {
    await app.close();
    upstream?.close();
    await rm(directory, { recursive: true, force: true });
  });
  const headers = { 'X-Noiee-Session': session, 'X-Noiee-Chat': '1' };
  const api = (path, extra) => fetch(base + path, { headers, ...extra });
  const post = (input) =>
    api('/api/chat/runs', {
      method: 'POST',
      body: JSON.stringify(input),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
  async function start(overrides = {}) {
    const input = {
      runId: randomUUID(),
      chatId: randomUUID(),
      userMessageId: randomUUID(),
      assistantMessageId: randomUUID(),
      thinking: 'standard',
      model,
      messages: [{ role: 'user', content: 'How does a paper kite stay stable?' }],
      ...overrides,
    };
    const { generation } = await (await post({ action: 'list' })).json();
    const prepared = await post({
      action: 'prepare',
      generation,
      inputDigest: chatRunDigest(input),
      runId: input.runId,
    });
    const { ticket, error } = await prepared.json();
    if (!prepared.ok) throw Error(error);
    const response = await post({ action: 'start', generation, ticket, ...input });
    const value = await response.json();
    if (!response.ok) throw Error(value.error);
    return input.runId;
  }
  async function until(runId, predicate = (value) => !value.live) {
    for (let count = 0; count < 180; count++) {
      const value = await (await post({ action: 'read', runId })).json();
      if (value.error) throw Error(value.error);
      if (predicate(value)) return value.run;
      await delay(15);
    }
    throw Error('Timed out while waiting for the local fixture.');
  }
  return { api, post, start, until, base, headers, upstream, directory, config };
}
