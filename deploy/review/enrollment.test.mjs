import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enrollment } from './enrollment.mjs';

test('review enrollment isolates workspaces, survives restarts and drops abandoned or idle hosts', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'review-test-'));
  const hosts = new Map();
  const code = 'ABCDE1234567';
  let time = 0;
  async function boot() {
    const service = await enrollment({ directory, code, capacity: 2, now: () => time, open: async (dir, touch, fresh) => {
      hosts.set(dir, { touch, fresh });
      return { pairingUrl: `fixture:${hosts.size}`, stop: () => hosts.delete(dir) };
    } });
    await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
    return service;
  }
  let service = await boot();
  t.after(async () => { await service.close(); rmSync(directory, { recursive: true }); });
  const post = (body, path = 'start') => fetch(`http://127.0.0.1:${service.server.address().port}/v1/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await post({ code: 'wrong' })).status, 403);
  assert.equal(hosts.size, 0);
  const [a, b] = await Promise.all([1, 2].map(async () => (await post({ code })).json()));
  assert.notEqual(a.workspaceId, b.workspaceId);
  assert.notEqual(a.pairingUrl, b.pairingUrl);
  assert.equal((await post({ code })).status, 503);
  assert.equal((await post({ ...a, endToken: b.endToken }, 'end')).status, 404);
  assert.equal(hosts.size, 2);
  const dir = join(directory, a.workspaceId);
  hosts.get(dir).touch();
  time += 301_000;
  await service.sweep();
  assert.deepEqual([...hosts.keys()], [dir]);
  await service.close();
  service = await boot();
  assert.equal(hosts.get(dir).fresh, false);
  const c = await (await post({ code })).json();
  assert.equal((await post(c, 'end')).status, 200);
  assert.deepEqual([...hosts.keys()], [dir]);
  time += 48 * 3600_000;
  await service.sweep();
  assert.equal(hosts.size, 0);
});
