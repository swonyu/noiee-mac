import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createChatServer, validateMessages } from '../app/server.mjs';
import { validateLocalModelOrigin } from '../app/local-model-http.mjs';
import { fixture, model, sample } from './fixture.mjs';

test('offline startup needs no service and rejects untrusted requests', async (t) => {
  const { api, base, post, headers } = await fixture(t, 'offline');
  assert.equal((await fetch(base)).status, 403);
  assert.equal((await api('/', { headers: { ...headers, Origin: 'null' } })).status, 403);
  const home = await api('/');
  assert.equal(home.status, 200);
  assert.match(home.headers.get('Content-Security-Policy'), /connect-src 'self'/);
  assert.equal(home.headers.get('Cache-Control'), 'no-store');
  assert.equal(home.headers.has('Set-Cookie'), false);
  const html = await home.text();
  assert.match(html, /<title>Noiee<\/title>/);
  const assets = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(assets.length >= 12);
  for (const path of assets) assert.equal((await api(path)).status, 200, path);
  for (const path of ['/server.mjs', '/launch.mjs', '/api/agent', '/api/tools', '/api/access', '/coding']) {
    assert.equal((await api(path)).status, 404, path);
  }
  assert.equal((await (await api('/api/models')).json()).status, 'disabled');
  assert.equal((await post({ action: 'start', kind: 'agent' })).status, 400);
  assert.equal((await post({ action: 'list' })).status, 200);
});

test('model endpoints must be explicit loopback HTTP origins', () => {
  for (const invalid of [
    '',
    'http://localhost:1234',
    'http://127.1:9876',
    'http://127.0.0.1:9876/chat',
    'http://127.0.0.1:65536',
    'https://127.0.0.1:1234',
    'http://127.0.0.1:1234?x',
    'http://127.0.0.1:1234#x',
    'http://127.0.0.1:0',
  ]) {
    assert.throws(() => validateLocalModelOrigin(invalid));
  }
  assert.equal(validateLocalModelOrigin('http://127.0.0.1:9876'), 'http://127.0.0.1:9876');
});

test('only a supported user turn can end a request', () => {
  for (const invalid of [
    [],
    [{ role: 'system', content: 'unexpected' }],
    [{ role: 'user', content: 'x'.repeat(96001) }],
    [{ role: 'assistant', content: 'wrong turn' }],
  ]) {
    assert.throws(() => validateMessages(invalid));
  }
});

const persistenceTest = 'model inventory and streaming preserve the answer without leaking session headers';
test(persistenceTest, async (t) => {
  const { api, start, until, post, upstream, directory, config } = await fixture(t);
  const catalog = await (await api('/api/models')).json();
  assert.equal(catalog.models[0]?.id, model);
  const id = await start();
  const events = await api('/api/chat/runs/' + id + '/events');
  assert.match(events.headers.get('Content-Type'), /text\/event-stream/);
  assert.match(await events.text(), /"status":"complete"/);
  const run = await until(id);
  assert.equal(run.content, sample);
  assert.equal(run.status, 'complete');
  assert.equal((await stat(join(directory, id + '.json'))).mode & 0o777, 0o600);
  const completions = upstream.requests.filter((req) => req.method === 'POST');
  assert.equal(completions.length, 1);
  assert.equal(completions[0].body.model, model);
  assert.equal(completions[0].body.tools, undefined);
  for (const { headers } of upstream.requests) {
    for (const key of ['cookie', 'authorization', 'x-noiee-session']) assert.equal(headers[key], undefined);
  }
  assert.equal((await post({ action: 'read', runId: randomUUID() })).status, 200);
  const restored = createChatServer(config);
  const port = await restored.listen();
  try {
    const read = await fetch('http://127.0.0.1:' + port + '/api/chat/runs', {
      method: 'POST',
      headers: { 'X-Noiee-Session': config.session, 'X-Noiee-Chat': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'read', runId: id }),
    });
    assert.equal((await read.json()).run.content, sample);
    assert.equal(upstream.requests.filter((req) => req.method === 'POST').length, 1);
  } finally {
    await restored.close();
  }
});

test('stopping a stream preserves the partial response', async (t) => {
  const { post, start, until } = await fixture(t, 'pending');
  const id = await start();
  await until(id, (value) => value.run.content.length > 0);
  await post({ action: 'stop', runId: id });
  const run = await until(id);
  assert.equal(run.status, 'stopped');
  assert.equal(run.content, sample.slice(0, 12));
});

for (const mode of ['redirect', 'ambiguous']) {
  test('inventory fails closed on ' + mode, async (t) => {
    const { api, upstream } = await fixture(t, mode);
    const result = await (await api('/api/models')).json();
    assert.equal(result.online, false);
    assert.equal(upstream.requests.length, 1);
  });
}
for (const mode of ['failure', 'incomplete']) {
  test('completion is not replayed after ' + mode, async (t) => {
    const { start, until, upstream } = await fixture(t, mode);
    const id = await start();
    const run = await until(id);
    assert.notEqual(run.status, 'complete');
    assert.equal(upstream.requests.filter((req) => req.method === 'POST').length, 1);
  });
}

test('unsafe run storage fails without writes', async (t) => {
  const { post, directory } = await fixture(t, 'offline');
  await chmod(directory, 0o755);
  const response = await post({ action: 'list' });
  assert.equal(response.status, 400);
  assert.deepEqual(await readdir(directory), []);
});

// Exercise the same persistence flow under the native launcher's filesystem
// restrictions. The harness reads this test and its fixture, and writes only in a fresh directory.
if (!process.permission) {
  test('saved replies survive the desktop permission settings', async (t) => {
    const data = await realpath(await mkdtemp(join(tmpdir(), 'noiee-permissions-')));
    t.after(() => rm(data, { recursive: true, force: true }));
    const app = fileURLToPath(new URL('../app/', import.meta.url));
    const entry = fileURLToPath(import.meta.url);
    const fixture = fileURLToPath(new URL('./fixture.mjs', import.meta.url));
    const args = [
      '--permission',
      '--allow-fs-read=' + app,
      // Older Node 22 releases require an explicit read grant for the entry module.
      '--allow-fs-read=' + entry,
      '--allow-fs-read=' + fixture,
      '--allow-fs-read=' + data,
      '--allow-fs-write=' + data,
      ...(process.allowedNodeEnvironmentFlags.has('--allow-net') ? ['--allow-net'] : []),
      '--test-name-pattern=^' + persistenceTest + '$',
      entry,
    ];
    const child = spawnSync(process.execPath, args, {
      env: { TMPDIR: data },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(child.status, 0, child.stdout + child.stderr);
    assert.ok(child.stdout.includes(persistenceTest), 'The restricted persistence test did not run.');
  });
}

for (const [mode, expected] of [['complete-open', 'complete'], ['incomplete-open', 'error']]) {
  test('DONE settles the reply before the connection closes (' + mode + ')', async (t) => {
    const { start, until, upstream } = await fixture(t, mode);
    const run = await until(await start());
    assert.equal(run.status, expected);
    assert.equal(run.content, sample);
    if (expected === 'error') assert.match(run.error, /missing finish reason/i);
    assert.equal(upstream.requests.filter((req) => req.method === 'POST').length, 1);
  });
}

test('racing submissions and repeated stops preserve one saved reply without replay', async (t) => {
  const { post, start, until, upstream } = await fixture(t, 'pending');
  const input = {
    runId: randomUUID(),
    chatId: randomUUID(),
    userMessageId: randomUUID(),
    assistantMessageId: randomUUID(),
  };
  const { runId } = input;
  await Promise.all([start(input), start(input)]);
  await until(runId, (value) => value.run.content.length > 0);
  await Promise.all([post({ action: 'stop', runId }), post({ action: 'stop', runId })]);
  await start(input);
  await assert.rejects(start({ ...input, messages: [{ role: 'user', content: 'Different' }] }), /different input/);
  const saved = await until(runId);
  assert.equal(saved.status, 'stopped');
  assert.equal(saved.content, sample.slice(0, 12));
  assert.equal(upstream.requests.filter((req) => req.method === 'POST').length, 1);
});

test('losing the connection preserves partial text without resending', async (t) => {
  const { start, until, upstream } = await fixture(t, 'pending');
  const runId = await start();
  await until(runId, (value) => value.run.content.length > 0);
  upstream.close();
  const run = await until(runId);
  assert.equal(run.status, 'error');
  assert.equal(run.content, sample.slice(0, 12));
  assert.equal(upstream.requests.filter((req) => req.method === 'POST').length, 1);
});
