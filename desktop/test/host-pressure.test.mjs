import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Artifacts } from '../desktop/artifacts.mjs';
import { client } from '../desktop/providers/opencode/index.mjs';
import { Workspace } from '../desktop/workspace.mjs';
import { LinkHost } from '../desktop/link/server.mjs';
import { LinkClient, pair } from '../desktop/remote/link-client.mjs';
import { SqliteWorkspaceStore } from '../desktop/workspace-sqlite.mjs';
import { Workspace as Starter } from './starter.mjs';
import { fakeClient, tick } from './fake-copilot.mjs';
import { AgentWork } from '../desktop/agent-work.mjs';
import { providerLines } from '../desktop/providers/lines.mjs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { ChunkAssembler, encodeChunkFrames, FRAME_PING, FRAME_PONG, PEER_CHANNEL_LABEL } from '../desktop/link/peer.mjs';

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'host-pressure-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return realpathSync(dir);
}

test('a fragmented engine event is bounded, then the next session still receives UTF-8 events', async () => {
  const { readEvents } = await import('../desktop/providers/opencode/stream.mjs');
  let dropped = 0;
  const events = [];
  async function* source() {
    yield Buffer.from('data: {"one":1}\n\ndata: ');
    for (let n = 0; n < 4096; n++) yield Buffer.alloc(8192, 97);
    for (const byte of Buffer.from('\r\n\r\ndata: {"n":"🪴"}\r\n\r\n')) yield Uint8Array.of(byte);
    yield Buffer.from('data: {"n":2}\n\ndata: {"n":3}\n\n');
  }
  await readEvents(source(), text => events.push(JSON.parse(text)), () => dropped++, 1024);
  assert.equal(dropped, 1);
  assert.deepEqual(events, [{one:1},{n:'🪴'},{n:2},{n:3}]);
});

test('oversized engine API bodies stop streaming instead of materializing giant resync snapshots', async () => {
  let chunks = 0, cancelled = false;
  const block = new Uint8Array(1024 * 1024).fill(32);
  const api = client('http://localhost', '', { fetcher: async () => new Response(new ReadableStream({
    pull(c) { if (++chunks > 40) c.close(); else c.enqueue(block); }, cancel() { cancelled = true; },
  })) });
  await assert.rejects(api.get('/api/session/1'), /too large/);
  assert.ok(cancelled && chunks < 40);
});

test('a single dense engine read lets host I/O run before the stream drains, preserving order', async () => {
  const { readEvents } = await import('../desktop/providers/opencode/stream.mjs');
  const events = Array.from({length: 24000}, (_, i) => String(i));
  const delivered = [];
  const progress = tick().then(() => delivered.length);
  await readEvents([Buffer.from(events.map(s => `data: ${s}\n\n`).join(''))], text => delivered.push(text), assert.fail);
  const first = await progress;
  assert.ok(first > 0 && first < events.length, `first I/O turn after ${first} events`);
  assert.deepEqual(delivered, events);
});

test('provider framing caps unterminated messages and drains the final reply in order across yields', async () => {
  const chunk = Buffer.from('abc');
  await assert.rejects(Array.fromAsync(providerLines([chunk, chunk], 5)), /oversized/);
  const expected = Array.from({ length: 150 }, (_, i) => `reply-${i}`);
  const wire = Buffer.from(expected.join('\r\n'));
  const seen = [];
  const progress = tick().then(() => seen.length);
  for await (const line of providerLines([wire])) seen.push(line);
  assert.ok(await progress < expected.length);
  assert.deepEqual(seen, expected);
});

test('session starts bypass the queue even when memory readings are exhausted', async t => {
  // The OS reading must never be an admission test, even on a tiny Linux host.
  t.mock.method(process, 'availableMemory', () => 0);
  const work = new AgentWork();
  const tasks = Array.from({ length: 80 }, () => ({}));
  const pending = tasks.map((task, i) => work.acquire(task, 'turn', i % 2 === 0));
  t.after(async () => { work.close(); await Promise.allSettled(pending); });
  assert.deepEqual([work.running.size, work.waiting.size], [80, 0]);
  await Promise.all(pending);
});

test('a busy chat cannot monopolize the next helper, and shutdown rejects waiters', async () => {
  const work = new AgentWork({ turns: 2 });
  const first = { run: 'a' };
  await work.acquire(first, 'helper');
  await work.acquire({ run: 'a' }, 'helper');
  const backlog = work.acquire({ run: 'a' }, 'helper');
  const other = work.acquire({ run: 'b' }, 'helper');
  work.release(first);
  await other;
  const cancelled = assert.rejects(backlog, /stopped/);
  work.close();
  await cancelled;
  await assert.rejects(work.acquire({}, 'turn'), /stopped/);
});

test('a paired phone keeps its session while direct hello, relay and WebRTC respond in another process', { timeout: 25000 }, async t => {
  const { WebSocketServer } = createRequire(new URL('../../mobile/relay/package.json', import.meta.url))('ws');
  const { RTCPeerConnection } = await import('werift');
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    res.writeHead(202).end();
  });
  const sockets = new WebSocketServer({ server });
  let pings = 0;
  sockets.on('connection', socket => socket.on('message', data => {
    if (String(data) === 'ping') { pings++; socket.send('pong'); }
    else socket.send(data);
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const pc = new RTCPeerConnection({ iceServers: [], iceUseDefaultStunServer: false });
  const channel = pc.createDataChannel(PEER_CHANNEL_LABEL);
  const lock = new Int32Array(new SharedArrayBuffer(4));
  const host = new Worker(new URL('./fixtures/stalled-workspace.mjs', import.meta.url), {
    workerData: { port: server.address().port, dir: scratch(t), lock },
  });
  t.after(async () => {
    Atomics.store(lock, 0, 2);
    Atomics.notify(lock, 0);
    await host.terminate();
    await pc.close();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.close();
  });
  const answer = once(host, 'message', { signal: AbortSignal.timeout(14000) });
  await pc.setLocalDescription(await pc.createOffer());
  host.postMessage({ type: 'offer', sdp: pc.localDescription.sdp });
  const [offer] = await answer;
  await pc.setRemoteDescription(offer.answer);
  const device = await pair(fetch, { hosts: ['127.0.0.1:' + offer.port], code: offer.code }, { name: 'Phone', platform: 'ios' });
  let sessions = 0;
  const phone = new LinkClient(device, {
    fetch: (url, init) => {
      if (url.endsWith('/session')) sessions++;
      return fetch(url, init);
    },
    onState() {}, onParts() {},
  });
  t.after(() => phone.stop());
  assert.deepEqual(await phone.call('models'), ['test-model']);
  assert.equal(sessions, 1);
  const deadline = Date.now() + 10000;
  while (channel.readyState !== 'open' && Date.now() < deadline) await tick(20);
  assert.equal(channel.readyState, 'open');
  const held = once(host, 'message', { signal: AbortSignal.timeout(3000) });
  host.postMessage('block');
  const [network] = await held;
  const url = 'http://127.0.0.1:' + network.port + '/botkins/v1/hello';
  const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
  assert.equal((await response.json()).serverId, network.serverId);
  assert.equal((await fetch(url, { headers: { Origin: 'https://invalid.example' } })).status, 403);
  assert.ok(network.pid > 0 && network.pid !== process.pid);
  assert.equal(network.relay, network.pid);
  assert.equal(network.peer, network.pid);
  const pending = phone.call('models');
  const before = pings;
  const frames = new ChunkAssembler();
  let pong;
  channel.onMessage.subscribe(packet => { pong = frames.push(packet); });
  for (const packet of encodeChunkFrames(1, Buffer.from([FRAME_PING, 0, 0, 0, 42]))) channel.send(packet);
  while (Atomics.load(lock, 0) === 1 && (!pong || pings - before < 2 || !requests.length)) await tick(10);
  assert.equal(Atomics.load(lock, 0), 1, 'all replies arrived before the workspace resumed');
  assert.deepEqual(pong, Buffer.from([FRAME_PONG, 0, 0, 0, 42]));
  Atomics.store(lock, 0, 2);
  Atomics.notify(lock, 0);
  assert.deepEqual(await pending, ['test-model']);
  assert.equal(sessions, 1, 'the in-flight encrypted call resumed without reconnecting');
  phone.stop();
  const closed = once(host, 'message', { signal: AbortSignal.timeout(3000) });
  host.postMessage('stop');
  await closed;
  assert.equal(requests.length, 1);
  assert.equal(requests[0].events[0].name, 'telemetry.toggled');
  assert.ok(requests[0].events.every(event => event.name !== 'app.opened'), 'off discarded the old queue');
});

test('phone access owns one child, recovers the same port after exit and releases it on shutdown', { timeout: 10000 }, async t => {
  const link = new LinkHost({
    dir: scratch(t), port: 0, relay: false,
    backend: { info: () => ({ app: 'Botkins', version: 'test' }), subscribe() {}, snapshot: () => ({}) },
  });
  t.after(() => link.stop());
  assert.equal(link.transport.pid, undefined);
  await link.setEnabled(true);
  const hello = 'http://127.0.0.1:' + link.port + '/botkins/v1/hello';
  const first = link.transport.child;
  const identity = await (await fetch(hello)).json();
  assert.equal(identity.pairing, false);
  link.startPairing();
  const exit = once(first, 'exit');
  first.kill();
  await exit;
  const deadline = Date.now() + 5000;
  let next;
  while (!next && Date.now() < deadline) {
    await tick(40);
    next = await fetch(hello).then(r => r.json()).catch(() => null);
  }
  assert.equal(next?.serverId, identity.serverId);
  assert.equal(next?.pairing, true);
  const child = link.transport.child;
  assert.notEqual(child.pid, first.pid);
  await link.setEnabled(false);
  assert.equal(link.transport.pid, undefined);
  assert.notEqual(child.exitCode ?? child.signalCode, null);
  await assert.rejects(fetch(hello));
});

test('a burst of chats queues before session open; Stop drops only its waiter and a helper can answer a saturated parent', async t => {
  const held = Promise.withResolvers(), ready = Promise.withResolvers();
  const seen = new Set();
  const fake = fakeClient(async (id, input, session) => {
    if (id.includes('-sub-')) return { data: { content: 'child reply' } };
    seen.add(id);
    if (seen.size === 1) {
      const result = JSON.parse(await session.tool('subagent_run', { async: false, task: 'assist' }));
      ready.resolve(result.reply);
    }
    await held.promise;
    return { data: { content: 'ok' } };
  });
  const ws = new Starter(scratch(t), fake.client, () => {});
  // Only a configured limit should exercise the queue.
  ws.agentWork.configure(4);
  const ids = Array.from({length: 16}, () => ws.createChat('pip'));
  const turns = ids.map(id => ws.send(id, 'work'));
  try {
    assert.equal(await ready.promise, 'child reply');
    assert.ok(seen.size < ids.length);
    const waiting = ids.at(-1);
    assert.ok(!fake.log.sessions.has(waiting));
    await ws.stop(waiting);
    await turns.at(-1);
    assert.equal(ws.state.runs.find(r => r.chatId === waiting).status, 'Stopped');
  } finally {
    held.resolve();
    await Promise.all(turns);
    ws.close();
  }
  assert.deepEqual(seen, new Set(ids.slice(0, -1)));
});

test('binary deletes and massive text changes are refused before attempting a text diff', async t => {
  const { patchProblem } = await import('../desktop/providers/botkins/default/patch-files.mjs');
  const dir = scratch(t);
  writeFileSync(join(dir, 'regular'), 'text');
  writeFileSync(join(dir, 'blob'), Buffer.from([1,0,2]));
  writeFileSync(join(dir, 'large'), 'text');
  truncateSync(join(dir, 'large'), 2 ** 30);
  const patch = x => patchProblem({patchText:`*** Begin Patch\n*** Update File: regular\n@@\n-text\n+new\n*** Delete File: ${x}\n*** End Patch`}, dir);
  assert.match(await patch('blob'), /binary/i);
  assert.match(await patch('large'), /large/i);
  assert.equal(await patch('regular'), null);
  assert.equal(readFileSync(join(dir, 'regular'), 'utf8'), 'text');
});

test('artifacts migrate once, upsert just the touched rows, and preserve IDs across reopen', t => {
  const dir = scratch(t);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const ws = { dir, sqlite: {db}, state: {bots: [{id:'b'}], chats: []} };
  const file = join(dir,'file.txt');
  writeFileSync(file,'hi');
  const old = JSON.stringify([{id:'legacy',source:'tool',path:file,botId:'b',time:1}]);
  writeFileSync(join(dir,'artifacts.json'),old);
  const index = new Artifacts(ws);
  const before = db.prepare('select total_changes() n').get().n;
  index.batch(() => {
    for(let i=2;i<=20;i++) index.record(file,{source:'tool',botId:'b',time:i});
  });
  assert.equal(db.prepare('select total_changes() n').get().n - before, 1);
  assert.equal(readFileSync(join(dir,'artifacts.json'),'utf8'),old);
  const reopened = new Artifacts(ws);
  assert.deepEqual(reopened.rows.map(r=>[r.id,r.time]),[['legacy',20]]);
  reopened.rows = []; reopened.save();
  assert.deepEqual(new Artifacts(ws).rows, []);
});

test('large finished helper steps stay in SQLite until read and survive unrelated and nested edits', t => {
  const dir = scratch(t);
  const store = new SqliteWorkspaceStore(dir);
  t.after(() => store.close());
  const state = store.load();
  const output = 'cold'.repeat(50000);
  state.runs = [{ id:'run', status:'Completed', teamwork:[{id:'helper', steps:[{id:'step',output}], reply:'ok'}] }];
  store.save(state, new Map());
  const loaded = store.load();
  const lazy = () => typeof Object.getOwnPropertyDescriptor(loaded.runs[0],'teamwork').get === 'function';
  assert.equal(lazy(), true);
  store.save(loaded, new Map());
  assert.equal(lazy(), true);
  const helper = loaded.runs[0].teamwork[0];
  assert.equal(helper.steps[0].output, output);
  helper.steps[0].output = 'changed';
  store.save(loaded, new Map());
  assert.equal(store.load({hydrateAllSteps:true}).runs[0].teamwork[0].steps[0].output, 'changed');
  assert.equal(store.db.prepare('PRAGMA auto_vacuum').get().auto_vacuum, 2);
});

test('a busy workspace never starts automatic pruning, even after the idle deadline', async () => {
  const ws = { active: new Map([['chat',{}]]), state:{settings:{workspacePrune:{auto:true}}}, pruneWorkspace:()=>assert.fail('started during turn') };
  assert.equal(await Workspace.prototype.runAutoPrune.call(ws), null);
});

test('service watchdog waits for sustained missing beats, not a missed timer or suspended host', async () => {
  const { missedBeats } = await import('../desktop/terminal/host-watchdog.mjs');
  const check = missedBeats(3);
  assert.equal(check(0),false); assert.equal(check(0),false);
  assert.equal(check(1),false); assert.equal(check(1),false);
  assert.equal(check(1),false); assert.equal(check(1),true);
  assert.equal(check(2),false);
});

test('overlapping phone starts share the listener and disabling during startup leaves nothing listening', { timeout: 5000 }, async t => {
  const link = new LinkHost({
    dir: scratch(t), port: 0, relay: false,
    backend: { info: () => ({ app: 'Botkins', version: 'test' }), subscribe() {}, snapshot: () => ({}) },
  });
  t.after(() => link.stop());
  await Promise.all([link.setEnabled(true), link.setEnabled(true)]);
  assert.equal(link.transport.channels.size, 1);
  await link.setEnabled(false);
  await Promise.all([link.setEnabled(true), link.setEnabled(false)]);
  assert.equal(link.enabled, false);
  assert.equal(link.transport.pid, undefined);
  assert.equal(link.server, null);
});
