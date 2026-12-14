import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { enrollment } from './enrollment.mjs';
import { limitedFetch } from './service.mjs';

function scratch(t) {
  const directory = mkdtempSync(join(tmpdir(), 'service-'));
  t.after(() => rmSync(directory, { recursive: true }));
  return directory;
}

test('the landing page clears the fragment and only opens valid invitations; starts are bounded', async t => {
  const code = 'ABCDEFGH2345';
  const service = await enrollment({ directory: scratch(t), code, capacity: 1, open: async () => { throw new Error('relay offline'); } });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  t.after(() => service.close());
  const base = `http://127.0.0.1:${service.server.address().port}`;
  const page = await fetch(base);
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.match(await page.text(), /src="\/open.js"/);
  const source = await (await fetch(base + '/open.js')).text();
  for (const input of [code, 'invalid', 'ABCDEFGHIJKL', code + '%26extra']) {
    const steps = [];
    runInNewContext(source, { URLSearchParams, document: { querySelector: () => ({}) },
      location: { hash: '#c=' + input, replace: url => steps.push(url) }, history: { replaceState: (_, __, url) => steps.push(url) } });
    assert.deepEqual(steps, input === code ? ['/', 'botkins://demo?c=' + code] : ['/']);
  }
  const start = () => fetch(base + '/v1/start', { method: 'POST', body: JSON.stringify({ code }), headers: { 'content-type': 'application/json' } });
  const error = await start();
  assert.equal(error.status, 503);
  assert.deepEqual(await error.json(), { error: 'unavailable' });
  for (let i = 0; i < 29; i++) await fetch(base + '/v1/start', { method: 'POST' });
  assert.equal((await start()).status, 429);
});

test('concurrent attempts share a rolling minute and day budget even after restart', async t => {
  const directory = scratch(t);
  let time = 0, calls = 0;
  const boot = () => limitedFetch(directory, () => { calls++; return new Response(null); }, () => time);
  for (let minute = 0; minute < 6; minute++) {
    const send = boot();
    const responses = await Promise.all(Array.from({ length: 10 }, () => send('fixture', { method: 'POST' })));
    assert.equal(responses.filter(r => r.ok).length, minute < 5 ? 8 : 0);
    time += 60_000;
  }
  assert.equal(calls, 40);
  time = 86_400_000;
  assert.equal((await boot()('fixture', { method: 'POST' })).ok, true);
});
