import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { enrollment } from './enrollment.mjs';
import { opener } from './host.mjs';
import { createReviewChat } from './openrouter.mjs';

// Reserve before sending, including retries. One process owns the budget across all leases.
export function limitedFetch(directory, send = fetch, now = Date.now) {
  const path = join(directory, 'requests.json');
  let attempts = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : [];
  if (!Array.isArray(attempts) || !attempts.every(Number.isSafeInteger)) throw new Error('Invalid provider ledger');
  return async (url, options) => {
    const time = now();
    attempts = attempts.filter(t => t > time - 86_400_000);
    if (attempts.length >= 40 || attempts.filter(t => t > time - 60_000).length >= 8) return new Response(null, { status: 403 });
    if (options.method === 'POST') {
      attempts.push(time);
      writeFileSync(path + '.tmp', JSON.stringify(attempts), { mode: 0o600 });
      renameSync(path + '.tmp', path);
    }
    return send(url, options);
  };
}

if (import.meta.main) {
  process.umask(0o077);
  const { STATE_DIRECTORY: directory, CREDENTIALS_DIRECTORY: credentials } = process.env;
  if (!directory || !credentials) throw new Error('Missing review service directories');
  const load = name => readFileSync(join(credentials, name), 'utf8').trim();
  const chat = createReviewChat({ apiKey: load('openrouter'), fetch: limitedFetch(directory) });
  const service = await enrollment({ directory, code: load('invitation'), capacity: 4, open: opener(chat) });
  service.server.listen(8789, '127.0.0.1');
  process.once('SIGTERM', () => service.close());
}
