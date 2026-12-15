import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Artifacts } from '../desktop/artifacts.mjs';
import { client } from '../desktop/providers/opencode/index.mjs';
import { Workspace } from '../desktop/workspace.mjs';
import { SqliteWorkspaceStore } from '../desktop/workspace-sqlite.mjs';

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
