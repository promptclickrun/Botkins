import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { enrollment } from './enrollment.mjs';
import { createReviewChat } from './openrouter.mjs';
import { opener } from './host.mjs';
import { workspace } from './workspace.mjs';

process.env.TSX_DISABLE_CACHE = '1';
process.env.TSX_TSCONFIG_PATH = fileURLToPath(new URL('../../mobile/tsconfig.json', import.meta.url));
const mobile = createRequire(new URL('../../mobile/package.json', import.meta.url));
const { require: load } = mobile('tsx/cjs/api');
const { FakeRelay } = load('../../mobile/tests/fake-relay.ts', import.meta.url);
const { pair, LinkClient } = load('../../mobile/src/link/client.ts', import.meta.url);
const { parsePairingUrl } = load('../../mobile/src/link/pairing.ts', import.meta.url);
const { relayFetch } = load('../../mobile/src/link/relay.ts', import.meta.url);
const { allocateDemo, demoTransport, readDemo, releaseDemo } = load('../../mobile/src/state/hostedDemo.ts', import.meta.url);

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'host-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
}

const reply = () => new Response('data: {"choices":[{"delta":{"content":"First"}}]}\n\ndata: {"choices":[{"delta":{"content":" reply"},"finish_reason":"stop"}],"usage":{"prompt_tokens":21,"completion_tokens":2}}\n\ndata: [DONE]\n\n');

test('mobile enrollment, free adapter and teardown use the same lease and pinned room', async t => {
  const dir = directory(t);
  const relay = new FakeRelay();
  const provider = createReviewChat({ apiKey: 'fixture', fetch: async (url, init) => {
    if (url.endsWith('/models')) return Response.json({ data: [{ id: 'vendor/model:free', pricing: { prompt: '0', completion: '0' }, supported_parameters: ['tools'] }] });
    const body = JSON.parse(init.body);
    assert.equal(body.messages.at(-1).content, 'Write a draft');
    assert.equal(body.tools, undefined);
    assert.equal(body.model, 'vendor/model:free');
    return new Response(reply().body, { headers: { 'content-type': 'text/event-stream' } });
  } });
  const service = await enrollment({ directory: dir, code: '0123456789AB', capacity: 1, open: opener(provider, relay.WebSocket) });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  t.after(() => service.close());
  const api = (url, init) => {
    assert.equal(new URL(url).origin, 'https://demo.botkins.app');
    return fetch(`http://127.0.0.1:${service.server.address().port}${new URL(url).pathname}`, init);
  };
  const fetcher = relayFetch(() => assert.fail('Direct route'), { WebSocket: relay.WebSocket, idleMs: 50 });
  let demo;
  await allocateDemo(api, '0123-4567-89ab', async (target, lease) => {
    const pairing = await pair(demoTransport(fetcher, target.hosts), target, { name: 'Demo phone', platform: 'ios' });
    demo = readDemo(JSON.stringify({ pairing, ...lease, lastUsedAt: Date.now() }));
  });
  assert.ok(demo);
  const link = new LinkClient(demo.pairing, { fetch: demoTransport(fetcher, demo.pairing.hosts), onParts() {}, onState() {} });
  t.after(() => link.stop());
  const room = await link.call('createChat', 'bot-mira');
  await link.call('send', room, 'Write a draft');
  const { parts } = await link.call('link.sync', { wait: 0, watch: [room] });
  assert.equal(parts['chat:' + room].messages.at(-1).text, 'First reply');
  await releaseDemo(api, demo);
  assert.deepEqual(readdirSync(dir), []);
});

test('two pinned phones pair once through separate relay rooms and reconnect to their own state', async t => {
  const relay = new FakeRelay();
  const open = opener(reply, relay.WebSocket);
  const fetcher = relayFetch(() => assert.fail('No direct connections'), { WebSocket: relay.WebSocket, idleMs: 50 });
  async function phone() {
    const dir = directory(t);
    const touch = t.mock.fn();
    let host = await open(dir, touch, true);
    const target = parsePairingUrl(host.pairingUrl);
    assert.ok(target.serverKey && target.serverId);
    assert.equal(target.hosts.length, 1);
    assert.match(target.hosts[0], /^relay![\w-]{43}@relay\.botkins\.app$/);
    const connect = () => pair(fetcher, target, { name: 'Demo', platform: 'ios' });
    const paired = await connect();
    assert.deepEqual(paired.hosts, target.hosts);
    assert.equal(touch.mock.callCount(), 1);
    await assert.rejects(connect(), /expired/);
    const client = () => new LinkClient(paired, { fetch: fetcher, onParts() {}, onState() {} });
    let link = client();
    t.after(async () => { link.stop(); await host.stop(); });
    return {
      call: (...args) => link.call(...args),
      async restart() {
        link.stop();
        await host.stop();
        host = await open(dir, touch, false);
        assert.equal(host.pairingUrl, null);
        await delay(50);
        link = client();
      },
    };
  }
  const [a, b] = await Promise.all([phone(), phone()]);
  const { parts } = await a.call('link.sync', { wait: 0 });
  assert.ok(parts.spaces.length && parts.projects.length);
  assert.equal(parts.meta.capabilities.includes('device-v1'), false);
  assert.equal(JSON.stringify(parts).includes(process.cwd()), false);
  const id = await a.call('addBot', { name: 'Editor' });
  const room = await a.call('mainChat', id);
  await a.call('send', room, 'Write a line.');
  const sync = await a.call('link.sync', { wait: 0, watch: [room] });
  assert.equal(sync.parts['chat:' + room].messages.at(-1).text, 'First reply');
  await assert.rejects(b.call('mainChat', id));
  for (const method of ['link.pair.start', 'link.screen.info', 'link.device.set', 'link.credentials.list', 'readFile', 'link.upload', 'spaces.dbExec', 'plugins.install']) {
    await assert.rejects(a.call(method), /unavailable in the demo/);
  }
  await a.restart();
  assert.equal(await a.call('mainChat', id), room);
  assert.ok((await b.call('agents.browse', {})).agents.length > 0);
});

test('sample approvals, project tasks, live text and usage survive restart; incomplete streams fail', async t => {
  const dir = directory(t);
  let backend = workspace(dir, true, reply);
  const state = backend.snapshot();
  const chunks = [];
  backend.subscribe(() => chunks.push(...Object.values(state.streams)));
  const count = state.projects[0].todos.length;
  await backend.call('respond', [state.requests[0].id, { action: 'approve' }]);
  assert.equal(state.projects[0].todos.length, count + 1);
  const space = await backend.call('spaces.create', [{ name: 'Drafts' }]);
  const before = (await backend.call('usage', [30])).totals.output;
  const id = await backend.call('saveTask', [{ title: 'Write a draft', projectId: 'p1', botId: 'bot-mira', status: 'ready' }]);
  await delay(20);
  assert.ok(chunks.includes('First'));
  assert.equal((await backend.call('usage', [30])).totals.output, before + 2);
  backend.close();
  backend = workspace(dir, false, () => new Response('data: {"choices":[]}\n'));
  const task = backend.snapshot().tasks.find(t => t.id === id);
  assert.equal(task.status, 'done');
  assert.equal(task.result, 'First reply');
  assert.equal((await backend.call('spaces.read', [space])).id, space);
  assert.equal(backend.snapshot().requests.length, 0);
  await backend.call('send', [task.threadChatId, 'Continue']);
  await delay(20);
  assert.equal(backend.snapshot().runs[0].status, 'Failed');
  backend.close();
});
