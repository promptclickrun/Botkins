import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { opener } from './host.mjs';
import { workspace } from './workspace.mjs';

process.env.TSX_DISABLE_CACHE = '1';
const mobile = createRequire(new URL('../../mobile/package.json', import.meta.url));
const { require: load } = mobile('tsx/cjs/api');
const { FakeRelay } = load('../../mobile/tests/fake-relay.ts', import.meta.url);
const { pair, LinkClient } = load('../../mobile/src/link/client.ts', import.meta.url);
const { parsePairingUrl } = load('../../mobile/src/link/pairing.ts', import.meta.url);
const { relayFetch } = load('../../mobile/src/link/relay.ts', import.meta.url);

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'host-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
}

const reply = () => new Response('data: {"choices":[{"delta":{"content":"First"}}]}\n\ndata: {"choices":[{"delta":{"content":" reply"},"finish_reason":"stop"}],"usage":{"prompt_tokens":21,"completion_tokens":2}}\n\ndata: [DONE]\n\n');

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
