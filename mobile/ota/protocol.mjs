// Shared by the offline release tools and the read-only update endpoint.
export const origin = 'https://updates.botkins.app';
export const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
export const digest = /^[a-f0-9]{64}$/;
export const mime = {
  js: 'application/javascript', css: 'text/css', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp', avif: 'image/avif',
  ttf: 'font/ttf', otf: 'font/otf', wav: 'audio/wav', mp3: 'audio/mpeg', m4a: 'audio/mp4',
  xml: 'application/xml', json: 'application/json', mp4: 'video/mp4', html: 'text/html', db: 'application/octet-stream',
};

export function check(ok, reason) {
  if (!ok) throw Error(reason);
}

export function runtimeOf({ platform, channel, fingerprint }) {
  check(['ios', 'android'].includes(platform) && ['production', 'beta'].includes(channel)
    && typeof fingerprint === 'string' && digest.test(fingerprint), 'Invalid runtime');
  return `botkins-${platform}-${channel}-${fingerprint}`;
}

export function assetPath(hash, ext) {
  check(typeof hash === 'string' && /^[\w-]{43}$/.test(hash) && Object.hasOwn(mime, ext), 'Invalid asset');
  return `assets/${ext}/${hash}`;
}

function validateAsset(asset, launch) {
  const ext = launch ? 'js' : asset.fileExtension?.slice(1);
  check((launch ? asset.fileExtension === undefined : asset.fileExtension === '.' + ext)
    && asset.url === origin + '/' + assetPath(asset.hash, ext)
    && asset.contentType === mime[ext] && typeof asset.key === 'string'
    && /^[a-f\d]{32,64}$/.test(asset.key), 'Invalid asset metadata');
}

export function parseBody(text, runtime) {
  const body = JSON.parse(text);
  const directive = body.type === 'rollBackToEmbedded';
  const metadata = directive ? body.extra : body.metadata;
  const date = directive ? body.parameters?.commitTime : body.createdAt;
  const id = directive ? metadata?.id : body.id;
  check(typeof id === 'string' && uuid.test(id) && typeof date === 'string'
    && new Date(date).toISOString() === date, 'Invalid release identity');
  check(runtimeOf(metadata) === runtime, 'Incompatible release');
  if (!directive) {
    check(body.type === undefined && body.runtimeVersion === runtime && Array.isArray(body.assets)
      && body.extra?.expoClient?.slug === 'botkins' && digest.test(metadata.release), 'Invalid manifest');
    validateAsset(body.launchAsset, true);
    const keys = new Set();
    for (const asset of body.assets) {
      validateAsset(asset, false);
      check(!keys.has(asset.key), 'Duplicate asset');
      keys.add(asset.key);
    }
  }
  return { body, id, date, directive, metadata };
}

const common = {
  'expo-protocol-version': '1', 'expo-sfv-version': '0',
  'expo-manifest-filters': '', 'expo-server-defined-headers': '',
  'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
};

export function empty(status) {
  return new Response(null, { status, headers: common });
}

// SDK 58 sends all three types. Honor explicit media exclusions before wildcards.
export function negotiate(accept, multipartOnly) {
  const ranges = (accept ?? '*/*').toLowerCase().split(',').map(value => {
    const [type, ...params] = value.trim().split(/\s*;\s*/);
    const q = Number(params.find(p => p.startsWith('q='))?.slice(2) ?? 1);
    return { type, q: q >= 0 && q <= 1 ? q : 0 };
  });
  let best = 0, selected;
  for (const type of multipartOnly ? ['multipart/mixed'] : ['multipart/mixed', 'application/expo+json', 'application/json']) {
    for (const range of [type, type.split('/')[0] + '/*', '*/*']) {
      const match = ranges.find(r => r.type === range);
      if (!match) continue;
      if (match.q > best) { best = match.q; selected = type; }
      break;
    }
  }
  return selected;
}

export function signedResponse(accept, { body, signature }, directive) {
  const type = negotiate(accept, directive);
  if (!type) return empty(406);
  const sfv = `sig="${signature}", keyid="main", alg="rsa-v1_5-sha256"`;
  if (type !== 'multipart/mixed') {
    return new Response(body, { headers: { ...common, 'content-type': type, 'expo-signature': sfv } });
  }
  const boundary = 'botkins-' + crypto.randomUUID();
  const part = [`--${boundary}`, `Content-Disposition: form-data; name="${directive ? 'directive' : 'manifest'}"`,
    'Content-Type: application/json', 'expo-signature: ' + sfv, '', body, `--${boundary}--`, ''].join('\r\n');
  return new Response(part, { headers: { ...common, 'content-type': 'multipart/mixed; boundary=' + boundary } });
}
