import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Workspace } from './starter.mjs';
import { fakeClient } from './fake-copilot.mjs';
import { childWorkList, childWorkDetail } from '../desktop/child-work.mjs';
import { TASKS_EXTENSION_ID } from '@modelcontextprotocol/client/ext/tasks';

const task = { taskId: 'private-remote-id', status: 'working', createdAt: '2026-12-19T00:00:00Z', lastUpdatedAt: '2026-12-19T00:00:00Z', ttlMs: null, pollIntervalMs: 60000 };
const text = value => ({ content: [{ type: 'text', text: value }] });
const done = { ...task, status: 'completed', result: { ...text('finished report'), _meta: { private: 'hidden' } } };
const tool = { name: 'report', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } };
const extension = { [TASKS_EXTENSION_ID]: {} };
const tick = () => new Promise(resolve => setImmediate(resolve));

// Run the real SDK over an in-process HTTP transport. No vendor, credential or model required.
async function setup(t, config = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'botkins-tasks-'));
  const calls = [], wakes = [];
  let ws, chatId, run, parent;
  const peer = { snapshot: task, ...config };
  const count = method => calls.filter(it => it.method === method).length;
  function open() {
    ws = new Workspace(dir, config.client ?? (async () => { throw new Error('unexpected provider'); }), () => {});
    if (config.shared) ws.chatPeople = () => ({ createdBy: 'owner', invited: ['guest'] });
    if (!config.client) ws.reactionTurn = async (id, prompt, context) => { wakes.push({ id, prompt, context }); };
    ws.fetch = async (_url, init) => {
      if (init.method !== 'POST') return new Response(null, { status: 405 });
      const req = JSON.parse(init.body);
      calls.push(req);
      const { id, method } = req;
      const reply = result => Response.json({ jsonrpc: '2.0', id, result: { resultType: 'complete', ...result } });
      switch (method) {
        case 'server/discover': return reply({ supportedVersions: ['2026-07-28'], capabilities: { tools: {}, extensions: peer.extensions ?? extension }, ttlMs: 0, cacheScope: 'private', _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'reports', version: '1' } } });
        case 'initialize': return reply({ protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'reports', version: '1' } });
        case 'notifications/initialized': return new Response(null, { status: 202 });
        case 'tools/list': return reply({ tools: [peer.tool ?? tool], ttlMs: 0, cacheScope: 'private' });
        case 'tools/call':
          if (peer.http) return new Response(null, { status: peer.http });
          if (peer.rpc) return Response.json({ jsonrpc: '2.0', id, error: peer.rpc });
          return reply(await (peer.call?.() ?? peer.result ?? { ...task, resultType: 'task' }));
        case 'tasks/get': return reply(await (peer.get?.() ?? peer.snapshot));
        case 'tasks/cancel': return reply(await (peer.cancel?.() ?? {}));
        case 'tasks/update': return reply({});
        default: throw new Error(method);
      }
    };
  }
  open();
  t.after(async () => { await ws.mcpApps.close(); ws.connects.close(); rmSync(dir, { recursive: true, force: true }); });
  ws.state.mcpServers.push({ id: 'reports-id', type: 'http', name: 'reports', url: 'https://reports.invalid/mcp', enabled: true });
  const bot = ws.state.bots[0];
  chatId = ws.createChat(bot.id);
  run = { id: 'origin', chatId, status: 'Working', time: Date.now() };
  parent = { run, stopped: false };
  ws.state.runs.unshift(run);
  ws.active.set(chatId, parent);
  const routed = await ws.mcpApps.prepare(bot, { routeAll: true });
  const [call] = ws.mcpApps.tools(bot, ws.chat(chatId), run, parent, routed);
  const rows = () => childWorkList(ws).filter(r => r.kind === 'mcp');
  return { get ws() { return ws; }, peer, calls, count, chatId, bot, run, parent, wakes, rows,
    start: () => call.handler({ topic: 'private-arguments' }),
    end() { run.status = 'Completed'; ws.active.delete(chatId); ws.save(); },
    async restart() { await ws.mcpApps.close(); ws.connects.close(); open(); ws.resumeActive(); await tick(); },
    async poll() { await ws.mcpApps.tasks.poll(rows()[0].id); await tick(); },
  };
}

test('SDK accepts a handle, follows it after restart, and delivers once without resending the tool', async t => {
  const h = await setup(t);
  assert.match(await h.start(), /background/i);
  const [row] = h.rows();
  assert.equal(row.status, 'running');
  assert.equal(row.stoppable, true);
  assert.equal(childWorkDetail(h.ws, h.chatId, row.id).label, row.label);
  assert.doesNotMatch(JSON.stringify(h.ws.snapshot()), /private-remote-id|private-arguments/);
  h.end();
  await h.restart();
  assert.equal(h.rows()[0].id, row.id);
  assert.equal(h.wakes.length, 0);
  h.peer.snapshot = done;
  await h.poll();
  assert.equal(h.count('tools/call'), 1);
  assert.equal(h.wakes.length, 1);
  assert.match(h.wakes[0].prompt, /finished report/);
  assert.doesNotMatch(h.wakes[0].prompt, /hidden|private-remote-id/);
  await h.restart();
  assert.equal(h.wakes.length, 1);
  assert.equal(h.rows()[0].status, 'done');
});

test('plain results on a task-capable connection stay inline', async t => {
  const h = await setup(t, { result: text('ready') });
  assert.equal(await h.start(), 'ready');
  assert.deepEqual(h.rows(), []);
  assert.equal(h.count('tasks/get'), 0);
});

test('eager harnesses discover a task-only server even with a pre-Tasks negative cache', async t => {
  const h = await setup(t);
  const server = h.ws.integrations.servers[0];
  const apps = h.ws.mcpApps;
  apps.known[server.id] = { key: apps.identity(server).key, views: false };
  apps.discover(server);
  await Promise.all(apps.looking.values());
  assert.equal(apps.wanted(server), true);
  assert.equal(apps.known[server.id].views, false);
  h.end(); await h.restart();
  assert.equal(h.ws.mcpApps.wanted(h.ws.integrations.servers[0]), true);
});

test('Stop sends cancel once; an acknowledgement is not a terminal result', async t => {
  const h = await setup(t);
  await h.start(); h.end();
  const id = h.rows()[0].id;
  await assert.rejects(h.ws.stopHelper('other', id));
  await h.ws.stopHelper(h.chatId, id);
  assert.equal(h.count('tasks/cancel'), 1);
  assert.match(h.rows()[0].intent, /stopping/i);
  h.peer.snapshot = { ...task, status: 'cancelled' };
  await h.poll();
  assert.equal(h.rows()[0].status, 'stopped');
  assert.equal(h.wakes.length, 0);
});

test('revocation prevents a poll and suppresses the wake', async t => {
  const h = await setup(t);
  await h.start(); h.end();
  h.bot.mcpOff = ['reports-id'];
  await h.poll();
  assert.equal(h.count('tasks/get'), 0);
  assert.equal(h.wakes.length, 0);
  assert.equal(h.rows()[0].status, 'failed');
});

const form = { ...task, status: 'input_required', inputRequests: { region: { method: 'elicitation/create', params: {
  mode: 'form', message: 'Choose region', requestedSchema: { type: 'object', properties: { region: { type: 'string' } }, required: ['region'] },
} } } };

test('task input uses an owner form, survives chat activity, and answers the same handle', async t => {
  const h = await setup(t, { snapshot: form });
  await h.start(); h.end();
  const caps = h.calls.find(c => c.method === 'tools/call').params._meta['io.modelcontextprotocol/clientCapabilities'];
  assert.deepEqual(caps.extensions[TASKS_EXTENSION_ID], {});
  assert.deepEqual(caps.elicitation, { form: {} });
  const waiting = h.poll();
  await tick();
  const [row] = h.rows();
  assert.equal(row.status, 'waiting');
  const [id] = row.requests;
  h.ws.interactions.cancel(h.chatId);
  assert.throws(() => h.ws.interactions.respond(id, { action: 'accept', content: { region: 'west' } }, true, 'member'), /owner/);
  h.ws.interactions.respond(id, { action: 'accept', content: { region: 'west' } });
  await waiting;
  const updates = h.calls.filter(c => c.method === 'tasks/update');
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].params.inputResponses, { region: { action: 'accept', content: { region: 'west' } } });
  assert.equal(updates[0].params.taskId, task.taskId);
  assert.doesNotMatch(JSON.stringify(h.ws.mcpApps.tasks.persisted()), /west/);
  assert.equal(h.wakes.length, 0);
});

test('stopping during input closes the form without submitting an answer', async t => {
  const h = await setup(t, { snapshot: form });
  await h.start(); h.end();
  const pending = h.poll();
  await tick();
  assert.equal(h.rows()[0].status, 'waiting');
  h.peer.snapshot = { ...task, status: 'cancelled' };
  await h.ws.stopHelper(h.chatId, h.rows()[0].id);
  await pending;
  assert.equal(h.count('tasks/update'), 0);
  assert.equal(h.ws.interactions.snapshot().length, 0);
  assert.equal(h.rows()[0].status, 'stopped');
});

test('only one poll can run; account changes during I/O discard the result', async t => {
  const wait = Promise.withResolvers();
  const h = await setup(t, { get: () => wait.promise });
  await h.start(); h.end();
  const first = h.poll(), second = h.poll();
  await tick();
  h.ws.state.mcpServers[0].url = 'https://other.invalid/mcp';
  wait.resolve(done);
  await Promise.all([first, second]);
  assert.equal(h.count('tasks/get'), 1);
  assert.equal(h.wakes.length, 0);
  assert.equal(h.rows()[0].status, 'failed');
  assert.doesNotMatch(JSON.stringify(h.ws.mcpApps.tasks.persisted()), /finished report/);
});

test('normal calls do not advertise Tasks to unsupported servers or scoped turns', async t => {
  for (const enabled of [true, false]) {
    const h = await setup(t, { extensions: enabled ? extension : {}, result: text('ok') });
    if (enabled) h.run.scheduleId = 'routine';
    assert.equal(await h.start(), 'ok');
    const caps = h.calls.find(c => c.method === 'tools/call').params._meta['io.modelcontextprotocol/clientCapabilities'];
    assert.equal(caps.extensions[TASKS_EXTENSION_ID], undefined);
    assert.equal(caps.elicitation, undefined);
    assert.equal(h.ws.mcpApps.tasks.timers.size, 0);
  }
});

test('changed permission while waiting for a busy chat blocks delivery', async t => {
  const h = await setup(t, { snapshot: done });
  await h.start(); await h.poll();
  assert.equal(h.wakes.length, 0);
  h.bot.mcpOff = ['reports-id'];
  h.end(); h.ws.drain(h.chatId);
  assert.equal(h.wakes.length, 0);
  assert.doesNotMatch(JSON.stringify(h.ws.mcpApps.tasks.persisted()), /finished report/);
});

test('a lost receipt is never automatically resubmitted, including on a read-only tool', async t => {
  const h = await setup(t, { call() { throw new Error('Connection closed'); } });
  await assert.rejects(h.start(), { code: 'mcp_outcome_unknown' });
  assert.equal(h.count('tools/call'), 1);
  assert.equal(h.rows()[0].status, 'failed');
  h.end(); await h.restart();
  assert.equal(h.count('tools/call'), 1);
  assert.equal(h.count('tasks/get'), 0);
});

test('an identical write in the same live turn cannot repeat a lost submission', async t => {
  const h = await setup(t, { tool: { ...tool, annotations: { readOnlyHint: false } }, call() { throw new Error('Connection closed'); } });
  h.ws.interactions.permission = async () => ({ allow: true });
  await assert.rejects(h.start(), { code: 'mcp_outcome_unknown' });
  // The retention window for Activity must not determine when a live turn can send again.
  const tracker = h.ws.mcpApps.tasks;
  tracker.jobs.get(h.rows()[0].id).finished -= 86400001;
  h.ws.save();
  await assert.rejects(h.start(), { code: 'mcp_outcome_unknown', retry: false });
  assert.equal(h.count('tools/call'), 1);
  assert.equal(tracker.jobs.size, 1);
  h.end();
  assert.equal(tracker.jobs.size, 0);
});

for (const [name, config] of [
  ['gateway timeout', { http: 504 }],
  ['malformed handle', { result: { resultType: 'task', taskId: '' } }],
  ['invalid output', { tool: { ...tool, outputSchema: { type: 'object', required: ['report'] } }, result: text('not structured') }],
]) test(`${name} after submission keeps the no-replay receipt`, async t => {
  const h = await setup(t, config);
  await assert.rejects(h.start(), { code: 'mcp_outcome_unknown' });
  await assert.rejects(h.start(), /check the server before retrying/i);
  assert.equal(h.count('tools/call'), 1);
});

for (const [label, config, code] of [
  ['sign-in', { http: 401 }, 'mcp_auth'],
  ['invalid arguments', { rpc: { code: -32602, message: 'Expected a region' } }, 'mcp_protocol'],
  ['unknown tool', { rpc: { code: -32602, message: 'Unknown tool: report' } }, 'mcp_tool_missing'],
]) test(`a definitive ${label} rejection leaves no provisional task and preserves the normal error`, async t => {
  const h = await setup(t, config);
  const before = h.count('tools/list');
  await assert.rejects(h.start(), { code });
  assert.equal(h.count('tools/call'), 1);
  assert.equal(h.rows().length, 0);
  assert.deepEqual(h.ws.mcpApps.tasks.persisted(), {});
  if (code === 'mcp_tool_missing') assert.ok(h.count('tools/list') > before);
});

test('an owner job keeps its initiating writer after a different shared-chat member posts', async t => {
  const h = await setup(t, { shared: true, snapshot: done });
  await h.start(); h.end();
  h.ws.chat(h.chatId).messages.push({ role: 'user', text: 'Another question', author: { memberId: 'guest' } });
  assert.equal(h.ws.accessForTurn(h.ws.chat(h.chatId), {}).mcp, false);
  h.ws.save(); await h.restart(); await h.poll();
  assert.equal(h.count('tasks/get'), 1);
  assert.equal(h.wakes.length, 1);
  assert.equal(h.ws.accessForTurn(h.ws.chat(h.chatId), h.wakes[0].context.child).mcp, true);
});

for (const [field, value] of [['message', 'Enter your password'], ['description', 'Type the one-time code here']]) {
  test(`sensitive task input in the ${field} never opens an owner form`, async t => {
    const snapshot = structuredClone(form);
    const params = snapshot.inputRequests.region.params;
    if (field === 'message') params.message = value;
    else params.requestedSchema.properties.region.description = value;
    const h = await setup(t, { snapshot });
    await h.start(); h.end();
    const pending = h.poll(); await tick();
    const requests = h.ws.interactions.snapshot();
    for (const r of requests) h.ws.interactions.respond(r.id, { action: 'cancel' });
    await pending;
    assert.equal(requests.length, 0);
    assert.equal(h.count('tasks/update'), 0);
    assert.equal(h.rows()[0].status, 'failed');
  });
}

test('mutating task needs original approval, and denial creates no job', async t => {
  const h = await setup(t, { tool: { ...tool, annotations: { readOnlyHint: false } } });
  let requests = 0;
  h.ws.interactions.permission = async () => { requests++; return { allow: false }; };
  await assert.rejects(h.start(), /didn't allow/);
  assert.equal(requests, 1);
  assert.equal(h.count('tools/call'), 0);
  assert.equal(h.rows().length, 0);
});

test('a resumed task still enforces the original output schema', async t => {
  const h = await setup(t, { tool: { ...tool, outputSchema: { type: 'object', required: ['report'] } }, snapshot: done });
  await h.start(); h.end(); await h.restart(); await h.poll();
  assert.equal(h.rows()[0].status, 'failed');
  assert.doesNotMatch(h.wakes[0].prompt, /finished report/);
});

test('a real Workspace admits one result turn after the parent is free, without a user message', async t => {
  const { client, log } = fakeClient(async () => ({ data: { content: 'Your report is ready.' } }));
  const h = await setup(t, { client, snapshot: done });
  await h.start(); await h.poll();
  assert.equal(log.sent.length, 0);
  h.end(); h.ws.drain(h.chatId); h.ws.drain(h.chatId);
  await h.ws.active.get(h.chatId)?.done;
  assert.equal(log.sent.length, 1);
  assert.match(log.sent[0][1], /finished report/);
  assert.equal(h.ws.state.runs[0].childOf, h.run.id);
  const messages = h.ws.chat(h.chatId).messages;
  assert.equal(messages.filter(m => m.role === 'user').length, 0);
  assert.equal(messages.at(-1).text, 'Your report is ready.');
  assert.equal(h.ws.mcpApps.tasks.timers.size, 0);
});

test('retrying a pending job in the same run cannot submit it twice', async t => {
  const h = await setup(t);
  await h.start(); await h.start();
  assert.equal(h.count('tools/call'), 1);
  assert.equal(h.rows().length, 1);
  h.peer.snapshot = { ...task, status: 'failed', error: { code: 1, message: 'quota exceeded' } };
  h.end(); await h.poll();
  assert.match(h.wakes[0].prompt, /quota exceeded/);
  assert.equal(h.ws.mcpApps.tasks.timers.size, 0);
});

test('unchanged snapshots do not publish updates or wake a model, and a dropped poll only retries get', async t => {
  const h = await setup(t);
  await h.start(); h.end();
  let saves = 0;
  const save = h.ws.save.bind(h.ws);
  h.ws.save = (...args) => { saves++; return save(...args); };
  await h.poll(); await h.poll();
  assert.equal(saves, 0);
  assert.equal(h.ws.mcpApps.tasks.timers.size, 1);
  h.peer.get = () => { throw new Error('connection lost'); };
  await h.poll();
  assert.equal(h.wakes.length, 0);
  assert.equal(h.rows()[0].intent, 'Reconnecting');
  h.peer.get = () => done;
  await h.poll();
  assert.equal(h.count('tools/call'), 1);
  assert.equal(h.count('tasks/get'), 4);
  assert.equal(h.wakes.length, 1);
});

test('a secret field never opens a task form or sends data', async t => {
  const snapshot = structuredClone(form);
  snapshot.inputRequests.region.params.requestedSchema.properties.region.title = 'Password';
  const h = await setup(t, { snapshot });
  await h.start(); h.end(); await h.poll();
  assert.equal(h.ws.interactions.snapshot().length, 0);
  assert.equal(h.count('tasks/update'), 0);
  assert.equal(h.rows()[0].status, 'failed');
});

test('a new OAuth grant at the same URL cannot inherit a handle', async t => {
  const h = await setup(t);
  const server = h.ws.state.mcpServers[0];
  server.oauth = {};
  let grantId = 'first';
  h.ws.integrations.oauth.read = () => ({ grantId, accessToken: 'test-token' });
  h.ws.integrations.oauth.token = async () => h.ws.integrations.oauth.read();
  await h.start(); h.end();
  grantId = 'second';
  await h.poll();
  assert.equal(h.count('tasks/get'), 0);
  assert.equal(h.wakes.length, 0);
  assert.equal(h.rows()[0].status, 'failed');
});

test('a changed input request cannot collect the previous form answer', async t => {
  const h = await setup(t, { snapshot: form });
  await h.start(); h.end();
  const waiting = h.poll();
  await tick();
  h.peer.snapshot = done;
  h.ws.interactions.respond(h.rows()[0].requests[0], { action: 'accept', content: { region: 'east' } });
  await waiting; await h.poll();
  assert.equal(h.count('tasks/update'), 0);
  assert.equal(h.wakes.length, 1);
});

test('revoking access closes an outstanding form without a submission or a new timer', async t => {
  const h = await setup(t, { snapshot: form });
  await h.start(); h.end();
  const waiting = h.poll();
  await tick();
  h.bot.mcpOff = ['reports-id'];
  h.ws.mcpApps.sweep();
  await waiting;
  assert.equal(h.ws.interactions.snapshot().length, 0);
  assert.equal(h.ws.mcpApps.tasks.timers.size, 0);
  assert.equal(h.count('tasks/update'), 0);
  assert.equal(h.wakes.length, 0);
});

test('a cancel that loses a race to completion reports the server result', async t => {
  const h = await setup(t, { snapshot: done, cancel() { throw new Error('already finished'); } });
  await h.start(); h.end();
  await h.ws.stopHelper(h.chatId, h.rows()[0].id);
  await tick();
  assert.equal(h.rows()[0].status, 'done');
  assert.equal(h.count('tasks/cancel'), 1);
  assert.equal(h.wakes.length, 1);
});

test('a receipt saved before a crash cannot cause tools/call replay during recovery', async t => {
  const h = await setup(t);
  await h.start(); h.end();
  const job = h.ws.mcpApps.tasks.jobs.get(h.rows()[0].id);
  delete job.remote;
  h.ws.save();
  await h.restart();
  assert.equal(h.rows()[0].status, 'failed');
  assert.equal(h.count('tools/call'), 1);
  assert.equal(h.count('tasks/get'), 0);
  assert.match(h.wakes[0].prompt, /No confirmed task receipt/);
});
