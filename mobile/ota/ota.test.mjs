import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, verify } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { origin, parseBody, runtimeOf } from './protocol.mjs';
import { assertBaseline, fromExport, hex, History, validateFile } from './releases.mjs';
import { restore } from './cli.mjs';
import { bucket, service } from './worker.mjs';

// Test identities exist only for this process. No production key or credentials.
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const fingerprint = 'a'.repeat(64);
const beta = { platform: 'ios', channel: 'beta', fingerprint };
const prod = { ...beta, channel: 'production' };
const publish = { ...beta, action: 'publish', percent: 100 };
const promote = (target, percent = 100) => ({ ...prod, action: 'promote', target, percent });
const rollback = target => ({ ...prod, action: 'rollback', target, percent: 100 });
const current = '74ff0889-e990-40f6-90fb-10bb144dbfff';
const headers = context => ({
  'expo-protocol-version': '1', 'expo-platform': context.platform, 'expo-channel-name': context.channel,
  'expo-runtime-version': runtimeOf(context), 'eas-client-id': current,
  'expo-expect-signature': 'sig, keyid="main", alg="rsa-v1_5-sha256"',
  accept: 'multipart/mixed,application/expo+json,application/json',
});

function example(t) {
  const dir = mkdtempSync(join(tmpdir(), 'botkins-ota-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const history = new History(publicKey);
  const files = new Map();
  const env = {
    OTA_STAGE: 'production',
    OTA_RELEASES: { value: null, async get() { return this.value; }, async put(_, v) { this.value = v; } },
    ASSETS: { async fetch(url) { const path = new URL(url).pathname.slice(1);
      return files.has(path) ? new Response(files.get(path)) : new Response(null, { status: 404 }); } },
  };
  function payload(value, change = {}) {
    const bundle = '_expo/static/js/ios/index-abc.hbc';
    const path = 'assets/' + 'f'.repeat(32);
    mkdirSync(join(dir, '_expo/static/js/ios'), { recursive: true });
    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(join(dir, bundle), value);
    writeFileSync(join(dir, path), 'image');
    writeFileSync(join(dir, 'metadata.json'), JSON.stringify({ version: 0, bundler: 'metro', fileMetadata: {
      ios: { bundle, assets: [{ path, ext: 'png' }], ...change },
    } }));
    return fromExport(dir, 'ios', '1.0.16', (asset, data) => files.set(new URL(asset.url).pathname.slice(1), data));
  }
  function add(request, value) {
    const text = history.append(request, value && payload(value), privateKey, history.time + 1000);
    files.set('records/' + history.head + '.json', text);
    files.set('history.json', JSON.stringify([...history.entries.keys()]));
    return JSON.parse(text).id;
  }
  const call = (path, options) => service(history.plan()).fetch(new Request(origin + path, options), env);
  const get = (context, edits) => call('/manifest', { headers: { ...headers(context), ...edits } });
  return { history, env, files, add, call, get, payload, live() { env.OTA_RELEASES.value = history.head; } };
}

async function part(response, kind = 'manifest') {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('expo-protocol-version'), '1');
  assert.equal(response.headers.get('expo-sfv-version'), '0');
  assert.match(response.headers.get('cache-control'), /no-store/);
  const boundary = response.headers.get('content-type').split('boundary=')[1];
  assert.ok(boundary);
  const [head, payload] = (await response.text()).split('\r\n\r\n');
  assert.ok(head.includes(`name="${kind}"`));
  const [body, end] = payload.split('\r\n--' + boundary);
  assert.equal(end, '--\r\n');
  const sig = /expo-signature: sig="([^"]+)", keyid="main", alg="rsa-v1_5-sha256"/.exec(head)[1];
  assert.ok(verify('sha256', Buffer.from(body), publicKey, Buffer.from(sig, 'base64')));
  return JSON.parse(body);
}

test('SDK 58 multipart and JSON cover the exact signed bytes, with no stale cache', async t => {
  const x = example(t);
  assert.equal((await x.get(beta)).status, 204); // bootstrapped with an empty history
  const id = x.add(publish, 'one');
  x.live();
  const body = await part(await x.get(beta));
  assert.equal(body.id, id);
  assert.equal(body.assets[0].key, 'f'.repeat(32));
  assert.equal(body.assets[0].fileExtension, '.png');
  assert.equal((await x.get(beta, { 'expo-expect-signature': 'keyid="main", sig=?1, alg="rsa-v1_5-sha256"' })).status, 200);
  const res = await x.get(beta, { accept: 'application/expo+json;q=0.9, multipart/mixed;q=0.1' });
  assert.equal(res.headers.get('content-type'), 'application/expo+json');
  assert.ok(verify('sha256', Buffer.from(await res.text()), publicKey,
    Buffer.from(/sig="([^"]+)"/.exec(res.headers.get('expo-signature'))[1], 'base64')));
  for (const context of [prod, { ...beta, platform: 'android' }, { ...beta, fingerprint: 'b'.repeat(64) }]) {
    assert.equal((await x.get(context)).status, 204);
  }
  const same = await x.get(beta, { 'expo-current-update-id': id.toUpperCase() });
  assert.equal(same.status, 204);
  assert.equal(same.headers.get('content-type'), null);
});

test('reject malformed requests, missing client trust, wrong channel and platform', async t => {
  const x = example(t);
  x.add(publish, 'one');
  x.live();
  for (const edits of [{ 'expo-runtime-version': '' }, { 'expo-channel-name': 'production' },
    { 'expo-platform': 'android' }, { 'expo-channel-name': '' }]) {
    assert.equal((await x.get(beta, edits)).status, 400);
  }
  for (const edits of [{ 'expo-expect-signature': '' }, { 'expo-protocol-version': '0' },
    { 'expo-expect-signature': 'sig, keyid="unknown"' }, { accept: 'text/html' }]) {
    assert.equal((await x.get(beta, edits)).status, 406);
  }
});

test('missing production metadata, lost KV, altered signature or record serve no update', async t => {
  const x = example(t);
  const id = x.add(publish, 'one');
  x.add(promote(id));
  assert.equal((await x.get(prod)).status, 503);
  x.live();
  x.env.OTA_STAGE = 'preview';
  assert.equal((await x.get(prod)).status, 404);
  x.env.OTA_STAGE = 'production';
  const plan = x.history.plan();
  delete plan.current.routes[runtimeOf(prod)].percent;
  assert.equal((await x.get(prod)).status, 503);
  plan.current.routes[runtimeOf(prod)].percent = 100;
  assert.equal((await x.get(prod)).status, 200);
  const path = 'records/' + x.history.head + '.json';
  const bad = { ...JSON.parse(x.files.get(path)), signature: '' };
  x.files.set(path, JSON.stringify(bad));
  assert.equal((await x.get(prod)).status, 503);
  // Also reject an unsigned body when its content address matches the deployment.
  const hash = hex(JSON.stringify(bad));
  x.files.set('records/' + hash + '.json', JSON.stringify(bad));
  plan.current.routes[runtimeOf(prod)].primary = hash;
  assert.equal((await x.get(prod)).status, 503);
  plan.current.routes[runtimeOf(prod)].primary = x.history.head;
  x.files.delete(path);
  assert.equal((await x.get(prod)).status, 503);
  x.env.OTA_RELEASES.get = async () => { throw Error('offline'); };
  assert.equal((await x.get(prod)).status, 503);
});

test('immutable content promotion and stable, increasing cohorts with prior control', async t => {
  const x = example(t);
  const first = x.add(promote(x.add(publish, 'one')));
  const betaId = x.add(publish, 'two');
  const next = x.add(promote(betaId, 10));
  x.live();
  const before = await part(await x.get(beta));
  const members = new Map();
  for (let i = 0; i < 1000 && members.size < 2; i++) {
    const client = current.slice(0, -4) + i.toString(16).padStart(4, '0');
    const n = await bucket(runtimeOf(prod), client);
    assert.equal(n, await bucket(runtimeOf(prod), client.toUpperCase()));
    members.set(n < 10, client);
  }
  assert.equal(members.size, 2);
  assert.equal((await x.get(prod, { 'eas-client-id': '' })).status, 400);
  for (const [inside, client] of members) {
    const body = await part(await x.get(prod, { 'eas-client-id': client }));
    assert.equal(body.id, inside ? next : first);
    if (inside) {
      assert.notEqual(body.id, before.id);
      assert.deepEqual(body.launchAsset, before.launchAsset);
      assert.equal(body.metadata.release, before.metadata.release);
    }
  }
  const expand = { ...prod, action: 'expand', target: next, percent: 100 };
  assert.throws(() => x.add({ ...expand, percent: 1 }));
  x.add(expand);
  x.live();
  assert.equal((await part(await x.get(prod))).id, next);
});

test('rollback republishes old bytes with a later commit or a signed embedded directive', async t => {
  const x = example(t);
  const first = x.add(promote(x.add(publish, 'one')));
  const second = x.add(promote(x.add(publish, 'two')));
  x.live();
  // The client has already launched the newer payload. An older pointer alone
  // cannot pass Expo's timestamp selection.
  const launched = await part(await x.get(prod, { 'expo-current-update-id': first }));
  assert.equal(launched.id, second);
  const restored = x.add(rollback(first));
  x.live();
  const recovery = await part(await x.get(prod, { 'expo-current-update-id': launched.id }));
  assert.equal(recovery.id, restored);
  assert.ok(recovery.createdAt > launched.createdAt);
  assert.deepEqual(recovery.launchAsset, x.history.ids.get(first).body.launchAsset);
  const a = x.history.ids.get(first), b = x.history.ids.get(second), c = x.history.ids.get(restored);
  assert.notEqual(restored, first);
  assert.ok(c.date > b.date);
  assert.equal(c.metadata.release, a.metadata.release);
  x.add(rollback('embedded'));
  x.live();
  const directive = await part(await x.get(prod, {
    'expo-current-update-id': recovery.id, 'expo-embedded-update-id': current,
  }), 'directive');
  assert.equal(directive.type, 'rollBackToEmbedded');
  assert.ok(directive.parameters.commitTime > c.date);
  assert.equal((await x.get(prod, { accept: 'application/json' })).status, 406);
  assert.equal((await x.get(prod, { 'expo-current-update-id': current, 'expo-embedded-update-id': current })).status, 204);
  const replayed = await restore(publicKey, path => x.files.get(path), x.history.head);
  assert.deepEqual(replayed.plan(), x.history.plan());
  assert.equal(replayed.assets().size, 3);
  x.files.delete(new URL(b.body.launchAsset.url).pathname.slice(1));
  await assert.rejects(restore(publicKey, path => x.files.get(path), x.history.head));
});

test('operator gates require the matching deployed edition and previous active head', async t => {
  const x = example(t);
  const token = randomUUID();
  x.env.OTA_ACTIVATE_TOKEN = token;
  const post = (v = token, head = x.history.head) => x.call('/activate', { method: 'POST',
    headers: { authorization: 'Bearer ' + v, 'if-match': '"' + head + '"' } });
  const first = x.add(publish, 'one');
  assert.equal((await post('wrong')).status, 403);
  assert.equal((await post(token, 'stale')).status, 409);
  assert.equal((await post()).status, 204);
  x.add(publish, 'two');
  assert.equal((await part(await x.get(beta))).id, first);
  x.env.OTA_RELEASES.value = null;
  assert.equal((await post()).status, 409);
  x.env.OTA_STAGE = 'preview';
  assert.equal((await post()).status, 403);
});

test('reject incomplete exports, malformed manifests, untrusted history and unsafe replays', async t => {
  const x = example(t);
  assert.throws(() => x.payload('a', { bundle: '../bad.js' }));
  assert.throws(() => x.payload('a', { assets: [{ path: 'assets/../x', ext: 'js' }] }));
  const id = x.add(publish, 'one');
  const { body } = x.history.ids.get(id);
  for (const change of [{ metadata: undefined }, { id: 'x' }, { assets: [{}] },
    { runtimeVersion: runtimeOf(prod) }, { launchAsset: { ...body.launchAsset, url: 'https://example.com/' } }]) {
    assert.throws(() => parseBody(JSON.stringify({ ...body, ...change }), runtimeOf(beta)));
  }
  assert.throws(() => validateFile(body.launchAsset, Buffer.from('changed')));
  assert.throws(() => x.add({ ...promote(id), platform: 'android' }));
  assert.throws(() => x.add({ ...promote(id), fingerprint: 'c'.repeat(64) }));
  assert.throws(() => x.add({ ...promote(id), percent: 101 }));
  assert.throws(() => x.add(rollback(id)));
  assert.throws(() => assertBaseline(null, 'ios', 'production', fingerprint));
  assert.throws(() => assertBaseline(beta, 'ios', 'beta', 'c'.repeat(64)));
  const text = x.files.get('records/' + x.history.head + '.json');
  const unsigned = JSON.stringify({ ...JSON.parse(text), seal: undefined });
  assert.throws(() => new History(publicKey).accept(unsigned, hex(unsigned)));
  assert.throws(() => x.history.accept(text, hex(text)));
  await assert.rejects(restore(publicKey, path => x.files.get(path), null));
});

test('Android XML resources and Expo DOM assets preserve their Metro keys and file types', t => {
  const x = example(t);
  const xml = x.payload('entry', { assets: [{ path: 'assets/' + 'f'.repeat(32), ext: 'xml' }] });
  assert.equal(xml.assets[0].contentType, 'application/xml');
  assert.equal(xml.assets[0].key, 'f'.repeat(32));
  assert.equal(xml.assets[0].fileExtension, '.xml');
  assert.throws(() => x.payload('entry', { assets: [{ path: 'www.bundle/' + 'd'.repeat(32) + '.html', ext: 'js' }] }),
    /Invalid Metro path/);
});

test('production requires the pinned signer and its own runtime even for the same beta bytes', async t => {
  const x = example(t);
  const betaId = x.add(publish, 'copy correction');
  const productionId = x.add(promote(betaId));
  x.live();
  const manifest = await part(await x.get(prod));
  assert.equal(manifest.id, productionId);
  assert.equal(manifest.runtimeVersion, runtimeOf(prod));
  assert.deepEqual(manifest.launchAsset, x.history.ids.get(betaId).body.launchAsset);
  const plan = x.history.plan();
  const request = () => service(plan).fetch(new Request(origin + '/manifest', { headers: headers(prod) }), x.env);
  plan.current.routes[runtimeOf(prod)].primary = x.history.ids.get(betaId).hash;
  assert.equal((await request()).status, 503);
  plan.current.routes[runtimeOf(prod)].primary = x.history.head;
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
  plan.spki = other.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  assert.equal((await request()).status, 503);
});
