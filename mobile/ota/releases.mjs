// Node only. No npm dependencies execute in the signing job.
import { createHash, randomUUID, sign, verify, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assetPath, check, digest, mime, origin, parseBody, runtimeOf, uuid } from './protocol.mjs';

export const hex = value => createHash('sha256').update(value).digest('hex');
const base64url = value => createHash('sha256').update(value).digest('base64url');
const json = JSON.stringify;
const sealInput = event => Buffer.from('botkins-ota-v1\n' + json(event));
const sign64 = (key, value) => sign('sha256', value, key).toString('base64');
const valid = (key, value, signature) => typeof signature === 'string' &&
  verify('sha256', value, key, Buffer.from(signature, 'base64'));

export function verifier(pem) {
  const cert = new X509Certificate(pem);
  check(cert.publicKey.asymmetricKeyType === 'rsa' && cert.publicKey.asymmetricKeyDetails.modulusLength >= 2048
    && cert.keyUsage?.includes('1.3.6.1.5.5.7.3.3') // Extended key usage for code signing
    && cert.verify(cert.publicKey) && Date.parse(cert.validFrom) <= Date.now() && Date.now() < Date.parse(cert.validTo),
    'Need a current self-signed RSA update certificate');
  return cert.publicKey;
}

export function validateFile(asset, data) {
  check(data.length > 0 && data.length <= 25 * 1024 ** 2 && base64url(data) === asset.hash, 'Asset integrity or size check failed');
}

export function fromExport(dir, platform, version, save) {
  const metadata = JSON.parse(readFileSync(join(dir, 'metadata.json'), 'utf8'));
  const files = metadata.fileMetadata?.[platform];
  check(metadata.version === 0 && metadata.bundler === 'metro' && files && Array.isArray(files.assets)
    && new RegExp(`^_expo/static/js/${platform}/[a-zA-Z0-9_-]+[.]hbc$`).test(files.bundle), 'Invalid Expo export');
  function pack(path, ext, launch = false) {
    const data = readFileSync(join(dir, path));
    const hash = base64url(data);
    validateFile({ hash }, data);
    const asset = {
      hash, key: launch ? hex(data) : path.split('/').pop().split('.')[0],
      contentType: mime[ext], url: origin + '/' + assetPath(hash, ext),
      ...(!launch && { fileExtension: '.' + ext }),
    };
    save(asset, data);
    return asset;
  }
  const launchAsset = pack(files.bundle, 'js', true);
  const assets = files.assets.map(({ path, ext }) => {
    check(typeof path === 'string' && (/^assets\/[a-f0-9]{32}$/.test(path)
      || (/^www[.]bundle\/[a-f0-9]{32}[.](js|html|css)$/.test(path) && path.endsWith('.' + ext))), 'Invalid Metro path');
    return pack(path, ext);
  });
  return { launchAsset, assets, extra: { expoClient: { name: 'Botkins', slug: 'botkins', version } } };
}

export function assertBaseline(baseline, platform, channel, fingerprint) {
  check(baseline?.platform === platform && baseline.channel === channel
    && baseline.fingerprint === fingerprint && digest.test(fingerprint), 'No matching approved native fingerprint');
}

// Every signed event commits to its predecessor. Replay the whole chain before
// appending so an older release can never be promoted by renaming a file.
export class History {
  constructor(key) {
    this.key = key;
    this.ids = new Map();
    this.entries = new Map();
    this.routes = {};
    this.head = null;
    this.previous = null;
    this.time = 0;
  }

  snapshot() { return { head: this.head, routes: { ...this.routes } }; }

  // Build the bytes once. Promotion and rollback reuse content, but must have
  // a NEW uuid and timestamp because native selection is monotone by createdAt.
  compose(request, id, date, payload) {
    const { action, target, platform, channel, fingerprint, percent } = request;
    const runtime = runtimeOf(request);
    const active = this.routes[runtime];
    const source = this.ids.get(target);
    check(Number.isInteger(percent) && percent > 0 && percent <= 100, 'Invalid percentage');
    if (action === 'expand') {
      check(active && source?.hash === active.primary && percent > active.percent, 'Only expand the current rollout');
      return { runtime, route: { ...active, percent }, body: null };
    }
    check(uuid.test(id) && !this.ids.has(id) && Date.parse(date) > this.time, 'Reused identity or stale release');
    const metadata = { platform, channel, fingerprint };
    let body;
    if (action === 'publish') {
      check(channel === 'beta' && !target && percent === 100 && payload, 'Publish to beta first');
    } else if (action === 'promote') {
      check(channel === 'production' && source?.metadata.channel === 'beta' && !source.directive
        && source.metadata.platform === platform && source.metadata.fingerprint === fingerprint
        && source.hash === this.routes[source.body.runtimeVersion].primary
        && (!active || active.percent === 100), 'Expected the current compatible beta');
    } else if (action === 'rollback') {
      check(active && percent === 100, 'Rollback requires an active release at this runtime');
      if (target === 'embedded') {
        body = { type: 'rollBackToEmbedded', parameters: { commitTime: date }, extra: { ...metadata, id } };
      } else {
        check(source && !source.directive && source.body.runtimeVersion === runtime && source.hash !== active.primary,
          'Rollback requires an earlier release on the same channel and runtime');
      }
    } else throw Error('Unknown operation');
    if (!body) {
      const { launchAsset, assets, extra } = action === 'publish' ? payload : source.body;
      const release = hex(json({ launchAsset, assets, extra }));
      check(!active || this.entries.get(active.primary).metadata.release !== release, 'Already active');
      body = { id, createdAt: date, runtimeVersion: runtime, launchAsset, assets, metadata: { ...metadata, release }, extra };
    }
    return { runtime, body: json(body), route: { percent, control: percent < 100 ? active?.primary ?? null : null } };
  }

  append(request, payload, privateKey, now = Date.now()) {
    check(now > this.time, 'Clock must be ahead of the last release');
    const date = new Date(now).toISOString();
    const id = randomUUID();
    const { body, runtime } = this.compose(request, id, date, payload);
    if (body) parseBody(body, runtime);
    const event = { previous: this.head, request, date, id, body,
      signature: body ? sign64(privateKey, Buffer.from(body)) : null };
    const text = json({ ...event, seal: sign64(privateKey, sealInput(event)) });
    this.accept(text, hex(text));
    return text;
  }

  accept(text, hash) {
    check(hex(text) === hash, 'Changed release record');
    const { seal, ...event } = JSON.parse(text);
    const { previous, body, signature, request, date, id } = event;
    check(previous === this.head && valid(this.key, sealInput(event), seal), 'Untrusted release history');
    check(Date.parse(date) > this.time && new Date(date).toISOString() === date && uuid.test(id), 'Invalid event');
    const parsed = body && parseBody(body, runtimeOf(request));
    const next = this.compose(request, id, date, parsed?.body);
    check(body === next.body && (body === null ? signature === null : valid(this.key, Buffer.from(body), signature)),
      'Invalid signed update');
    this.previous = this.snapshot();
    this.time = Date.parse(date);
    this.entries.set(hash, { ...parsed, hash, request });
    if (body) {
      this.ids.set(id, this.entries.get(hash));
      next.route.primary = hash;
    }
    this.routes[next.runtime] = next.route;
    this.head = hash;
  }

  plan() {
    return { spki: this.key.export({ format: 'der', type: 'spki' }).toString('base64'),
      current: this.snapshot(), previous: this.previous };
  }

  assets() {
    const files = new Map();
    for (const { body, directive } of this.entries.values()) {
      if (body && !directive) for (const item of [body.launchAsset, ...body.assets]) files.set(item.url, item);
    }
    return files;
  }
}
