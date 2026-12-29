// Run from mobile/. Only "sign" can see the private key. Only "activate" can
// advance the deployed edition, after all referenced bytes are reachable.
import { createPrivateKey } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assetPath, check, digest, mime, origin, runtimeOf } from './protocol.mjs';
import { assertBaseline, fromExport, hex, History, validateFile, verifier } from './releases.mjs';

const json = path => JSON.parse(readFileSync(path, 'utf8'));
const recordPath = hash => `records/${hash}.json`;
const assetFile = asset => assetPath(asset.hash, asset.fileExtension?.slice(1) ?? 'js');
function write(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}
const stage = 'ota/generated/stage';
const output = 'ota/generated/public';
const trusted = () => verifier(readFileSync('ota/certificate.crt'));
const historyFile = 'history.json';

function options() {
  const { OP: action, PLATFORM: platform, CHANNEL: channel, FINGERPRINT: fingerprint,
    TARGET: target = '', PERCENT: percent } = process.env;
  const request = { action, platform, channel, fingerprint, target, percent: Number(percent) };
  runtimeOf(request);
  const approved = json(`ota/baselines/${platform}-${channel}-${fingerprint}.json`);
  assertBaseline(approved, platform, channel, fingerprint);
  check(!process.env.OTA_HEAD || digest.test(process.env.OTA_HEAD) || process.env.OTA_HEAD === 'empty', 'Invalid expected head');
  return request;
}

async function get(path) {
  const res = await fetch(origin + '/' + path, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(60000) });
  check(res.ok, 'Missing deployed ' + path);
  return Buffer.from(await res.arrayBuffer());
}

async function liveState() {
  const state = JSON.parse(await get('state'));
  check((state.active === null || digest.test(state.active)) && (state.deployed === null || digest.test(state.deployed)),
    'Invalid active revision');
  return state;
}

async function parallel(items, task) {
  const queue = Array.from(items);
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (queue.length) await task(queue.pop());
  }));
}

export async function restore(key, read, expected) {
  const history = new History(key);
  const hashes = JSON.parse(await read(historyFile));
  check(Array.isArray(hashes) && hashes.every(hash => typeof hash === 'string' && digest.test(hash))
    && hashes.length <= 100000, 'Invalid history');
  for (const hash of hashes) history.accept((await read(recordPath(hash))).toString(), hash);
  check(history.head === expected, 'Stale or incomplete history');
  await parallel(history.assets().values(), async asset => validateFile(asset, await read(assetFile(asset))));
  return history;
}

function finalize(history) {
  const files = Object.keys(mime).map(ext =>
    `/assets/${ext}/*\n  Content-Type: ${mime[ext]}\n  Cache-Control: public, max-age=31536000, immutable\n  X-Content-Type-Options: nosniff\n  Content-Security-Policy: default-src 'none'; sandbox`);
  write(output + '/_headers', [...files, '/history.json\n  Cache-Control: no-store', '/records/*\n  Cache-Control: public, max-age=31536000, immutable'].join('\n') + '\n');
  write(join(output, historyFile), JSON.stringify([...history.entries.keys()]));
  write('ota/generated/plan.json', JSON.stringify(history.plan()));
  const paths = readdirSync(output, { recursive: true, withFileTypes: true }).filter(x => x.isFile());
  check(paths.length <= 100000 && paths.length === history.entries.size + history.assets().size + 2,
    'Unexpected static files or Cloudflare file limit reached');
}

async function prepare(request, expected) {
  const state = await liveState();
  check(state.active === expected && state.deployed === expected, 'Pending or stale deployment');
  await restore(trusted(), async path => {
    const data = await get(path);
    write(join(stage, path), data);
    return data;
  }, expected);
  if (request.action === 'publish') {
    const { fingerprint } = await import('./native.mjs');
    const actual = await fingerprint(request.platform);
    check(actual === request.fingerprint, 'Native fingerprint mismatch. Build a new binary.');
    const payload = fromExport('dist', request.platform, json('package.json').version,
      (asset, data) => write(join(stage, assetFile(asset)), data));
    write(stage + '/candidate.json', JSON.stringify(payload));
    console.log('Candidate content SHA-256', hex(JSON.stringify(payload)));
  }
}

async function sign(request, expected) {
  const read = path => readFileSync(join(stage, path));
  const history = await restore(trusted(), read, expected);
  const payload = request.action === 'publish' ? json(stage + '/candidate.json') : null;
  // Rebuild a clean static directory. Never upload arbitrary files from an export or prior deployment.
  for (const hash of history.entries.keys()) write(join(output, recordPath(hash)), read(recordPath(hash)));
  if (payload) {
    check(Array.isArray(payload.assets), 'Missing candidate');
    for (const asset of [payload.launchAsset, ...payload.assets]) validateFile(asset, read(assetFile(asset)));
  }
  const key = createPrivateKey(process.env.OTA_PRIVATE_KEY);
  const text = history.append(request, payload, key);
  write(join(output, recordPath(history.head)), text);
  for (const asset of history.assets().values()) {
    const path = assetFile(asset);
    const data = read(path);
    validateFile(asset, data);
    write(join(output, path), data);
  }
  finalize(history);
  console.log('Signed', request.action, runtimeOf(request), 'record', history.head, 'id',
    history.entries.get(history.routes[runtimeOf(request)].primary).id);
}

async function run(command) {
  if (command === 'bootstrap') {
    check(process.argv[3] === '--empty-local-directory', 'Only for local bootstrap');
    finalize(new History(trusted()));
    return;
  }
  const request = options();
  check(process.env.OTA_HEAD, 'Pin the current /state head or explicitly select empty');
  const expected = process.env.OTA_HEAD === 'empty' ? null : process.env.OTA_HEAD;
  if (command === 'prepare') return prepare(request, expected);
  if (command === 'sign') return sign(request, expected);
  const plan = json('ota/generated/plan.json');
  check(plan.previous?.head === expected && digest.test(plan.current.head), 'Wrong parent');
  const local = path => readFileSync(join(output, path));
  const history = await restore(trusted(), command === 'activate' ? get : local, plan.current.head);
  check(JSON.stringify(history.plan()) === JSON.stringify(plan), 'Routing plan mismatch');
  const last = history.entries.get(history.head);
  check(JSON.stringify(last.request) === JSON.stringify(request), 'Different operation');
  if (command === 'verify') {
    const state = await liveState();
    check(state.active === expected && state.deployed === expected, 'Deployment has changed');
    return;
  }
  check(command === 'activate' && process.env.OTA_ACTIVATE_TOKEN, 'Missing activation authority');
  const state = await liveState();
  check(state.deployed === history.head && (state.active === expected || state.active === history.head),
    'Unreviewed deployment or stale operation');
  const res = await fetch(origin + '/activate', {
    method: 'POST', redirect: 'error',
    headers: { authorization: 'Bearer ' + process.env.OTA_ACTIVATE_TOKEN, 'if-match': '"' + history.head + '"' },
  });
  check(res.status === 204, 'Activation refused. Inspect /state before retrying.');
  console.log('Activated', history.head);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Never print an untrusted body, private key, request headers, or exception payload.
  run(process.argv[2]).catch(error => {
    const reason = error.constructor === Error && /^[A-Za-z0-9 ./_-]{1,150}$/.test(error.message)
      ? error.message : 'Check the certificate, signing material, metadata and release inputs.';
    console.error('OTA operation stopped.', reason);
    process.exitCode = 1;
  });
}
