import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const digest = value => createHash('sha256').update(value).digest();
const codePattern = /^[0-9A-HJKMNP-TV-Z]{12}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const idle = 48 * 60 * 60_000;
const pending = 5 * 60_000;
const landing = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Botkins demo</title>
<main><h1>Botkins demo</h1><p>In Botkins, choose Try a demo on the welcome screen and enter your code.</p>
<a hidden>Open in Botkins</a></main><script src="/open.js"></script></html>`;
const redirect = `const code = new URLSearchParams(location.hash.slice(1)).get('c');
history.replaceState(null, '', '/');
if (code && ${codePattern}.test(code)) {
  const link = document.querySelector('a');
  link.href = 'botkins://demo?c=' + code;
  link.hidden = false;
  location.replace(link.href);
}`;

// The invitation is never a Link pairing code. Each redemption opens a private host.
export async function enrollment({ directory, code, open, capacity, now = Date.now }) {
  if (!codePattern.test(code) || !Number.isSafeInteger(capacity) || capacity < 1) throw new Error('Invalid review configuration');
  const expected = digest(code);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const active = new Map();
  let starts = [];
  function save(entry) {
    const path = join(entry.dir, 'lease.json');
    writeFileSync(path + '.tmp', JSON.stringify(entry.lease), { mode: 0o600 });
    renameSync(path + '.tmp', path);
  }
  async function remove(entry) {
    if (entry.closing) return entry.closing;
    entry.closing = (async () => {
      await entry.host?.stop();
      rmSync(entry.dir, { recursive: true, force: true });
      active.delete(entry.id);
    })();
    return entry.closing;
  }
  async function launch(id, lease, fresh) {
    const entry = { id, dir: join(directory, id), lease };
    active.set(id, entry);
    try {
      if (fresh) {
        mkdirSync(entry.dir, { mode: 0o700 });
        save(entry);
      }
      entry.host = await open(entry.dir, () => {
        if (entry.closing || lease.expires <= now()) throw new Error('Demo expired');
        if (lease.expires > now() + idle - 60_000) return;
        lease.expires = now() + idle;
        lease.paired = true;
        save(entry);
      }, fresh);
      return entry;
    } catch (error) {
      active.delete(id);
      if (fresh) rmSync(entry.dir, { recursive: true, force: true });
      throw error;
    }
  }
  try {
    for (const file of readdirSync(directory, { withFileTypes: true })) {
      if (!file.isDirectory() || !uuid.test(file.name)) continue;
      const dir = join(directory, file.name);
      const lease = JSON.parse(readFileSync(join(dir, 'lease.json'), 'utf8'));
      if (!lease.paired || !Number.isSafeInteger(lease.expires) || lease.expires <= now()) rmSync(dir, { recursive: true });
      else await launch(file.name, lease, false);
    }
  } catch (error) {
    await Promise.allSettled([...active.values()].map(e => e.host.stop()));
    throw error;
  }
  async function sweep() {
    for (const e of active.values()) if (e.host && e.lease.expires <= now()) await remove(e);
  }
  const timer = setInterval(() => sweep().catch(() => console.error('Review workspace cleanup failed')), 30_000);
  timer.unref();
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 8_000 }, async (req, res) => {
    if (req.method === 'GET' && (req.url === '/' || req.url === '/open.js')) {
      res.writeHead(200, {
        'content-type': req.url === '/' ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8',
        'content-security-policy': "default-src 'none'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'",
        'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
      });
      return res.end(req.url === '/' ? landing : redirect);
    }
    const reply = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'POST' || !['/v1/start', '/v1/end'].includes(req.url)) return reply(404, {});
    if (req.url === '/v1/start') {
      starts = starts.filter(t => t > now() - 60_000);
      if (starts.length >= 30) return reply(429, { error: 'busy' });
      starts.push(now());
    }
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') return reply(415, {});
    let body;
    try {
      let text = '';
      req.setEncoding('utf8');
      for await (const part of req) {
        text += part;
        if (text.length > 1024) return reply(413, {});
      }
      body = JSON.parse(text);
    } catch { return reply(400, {}); }
    try {
      if (req.url === '/v1/end') {
        const entry = active.get(body?.workspaceId);
        if (!entry?.host || typeof body.endToken !== 'string' || !timingSafeEqual(digest(body.endToken), Buffer.from(entry.lease.hash, 'hex'))) return reply(404, {});
        await remove(entry);
        return reply(200, { ended: true });
      }
      if (typeof body?.code !== 'string' || !timingSafeEqual(expected, digest(body.code))) return reply(403, { error: 'invalid_code' });
      await sweep();
      if (active.size >= capacity) return reply(503, { error: 'busy' });
      const workspaceId = randomUUID();
      const endToken = randomBytes(32).toString('base64url');
      const entry = await launch(workspaceId, { hash: digest(endToken).toString('hex'), expires: now() + pending, paired: false }, true);
      if (res.destroyed) return await remove(entry);
      return reply(200, { workspaceId, endToken, pairingUrl: entry.host.pairingUrl });
    } catch {
      console.error('Review workspace operation failed');
      return reply(503, { error: 'unavailable' });
    }
  });
  async function close() {
    clearInterval(timer);
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await Promise.all([...active.values()].map(entry => entry.host.stop()));
  }
  return { server, close, sweep };
}
