import { check, digest, empty, negotiate, origin, parseBody, runtimeOf, signedResponse, uuid } from './protocol.mjs';

const encoder = new TextEncoder();
const bytes = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
const sha = async text => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
const headKey = 'ota:active:v1';

export async function bucket(runtime, client) {
  const data = await sha(runtime + ':' + client.toLowerCase());
  return new DataView(data.buffer).getUint32(0) % 100;
}

// The build embeds only the public verifier and the two audited routing tables.
// KV can select a complete edition, never an arbitrary manifest, channel or URL.
async function readRelease(env, plan, hash, runtime) {
  check(digest.test(hash), 'No release');
  const response = await env.ASSETS.fetch(origin + '/records/' + hash + '.json');
  check(response.ok, 'Missing release');
  const text = await response.text();
  check(Array.from(await sha(text), n => n.toString(16).padStart(2, '0')).join('') === hash, 'Wrong release');
  const record = JSON.parse(text);
  const key = await crypto.subtle.importKey('spki', bytes(plan.spki),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  check(await crypto.subtle.verify(key.algorithm.name, key, bytes(record.signature), encoder.encode(record.body)), 'Bad signature');
  return { ...parseBody(record.body, runtime), record };
}

async function manifest(headers, env, plan) {
  if (headers.get('expo-protocol-version') !== '1') return empty(406);
  const accept = headers.get('accept');
  if (!negotiate(accept, false)) return empty(406);
  const platform = headers.get('expo-platform'), channel = headers.get('expo-channel-name');
  const runtime = headers.get('expo-runtime-version');
  if (!['ios', 'android'].includes(platform) || !['production', 'beta'].includes(channel)
      || !runtime || !digest.test(runtime.slice(-64))
      || runtime !== runtimeOf({ platform, channel, fingerprint: runtime.slice(-64) })) return empty(400);
  if (env.OTA_STAGE === 'preview' && channel !== 'beta') return empty(404);
  // The SFV dictionary is unordered. Accept only the fields of our pinned signer.
  const fields = headers.get('expo-expect-signature')?.split(',').map(x => x.trim());
  if (fields?.length !== 3 || !fields.includes('keyid="main"') || !fields.includes('alg="rsa-v1_5-sha256"')
    || !(fields.includes('sig') || fields.includes('sig=?1'))) return empty(406);
  const head = await env.OTA_RELEASES.get(headKey);
  const noop = () => empty(negotiate(accept, true) ? 204 : 406);
  if (head === null && plan.current.head === null && plan.previous === null
    && Object.keys(plan.current.routes).length === 0) return noop();
  const table = [plan.current, plan.previous].find(t => t && t.head === head && digest.test(head));
  check(table, 'Unknown edition');
  const route = table.routes[runtime];
  if (!route) return noop();
  check(Number.isInteger(route.percent) && route.percent > 0 && route.percent <= 100
    && digest.test(route.primary) && (route.control === null || digest.test(route.control)), 'Missing metadata');
  let hash = route.primary;
  if (route.percent < 100) {
    const client = headers.get('eas-client-id');
    if (!client || !uuid.test(client)) return empty(400);
    if (await bucket(runtime, client) >= route.percent) hash = route.control;
  }
  if (!hash) return noop();
  const { record, directive, id } = await readRelease(env, plan, hash, runtime);
  const current = headers.get('expo-current-update-id')?.toLowerCase();
  if (directive ? current && current === headers.get('expo-embedded-update-id')?.toLowerCase() : current === id) return noop();
  return signedResponse(accept, record, directive);
}

// Only the already deployed, signed successor can be activated. No uploads or
// arbitrary KV writes. A separate environment reviewer releases the activation token.
async function activate(request, env, plan) {
  if (env.OTA_STAGE !== 'production' || !env.OTA_ACTIVATE_TOKEN || env.OTA_ACTIVATE_TOKEN.length < 32) return empty(403);
  const auth = request.headers.get('authorization') ?? '';
  const a = await sha(auth), b = await sha('Bearer ' + env.OTA_ACTIVATE_TOKEN);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  if (diff) return empty(403);
  const { head } = plan.current;
  if (!digest.test(head) || request.headers.get('if-match') !== '"' + head + '"') return empty(409);
  const active = await env.OTA_RELEASES.get(headKey);
  if (active === head) return empty(204);
  if (!plan.previous || active !== plan.previous.head) return empty(409);
  await env.OTA_RELEASES.put(headKey, head);
  return empty(204);
}

export function service(plan) {
  return {
    async fetch(request, env) {
      try {
        const url = new URL(request.url);
        if (!['production', 'preview'].includes(env.OTA_STAGE)
          || (env.OTA_STAGE === 'production' && url.origin !== origin)) return empty(404);
        if (request.method === 'POST' && url.pathname === '/activate') return await activate(request, env, plan);
        if (request.method !== 'GET') return empty(405);
        if (url.pathname === '/manifest') return await manifest(request.headers, env, plan);
        if (url.pathname === '/state') {
          return Response.json({ active: await env.OTA_RELEASES.get(headKey), deployed: plan.current.head },
            { headers: { 'cache-control': 'no-store' } });
        }
        return empty(404);
      } catch {
        // A malformed snapshot, unbound namespace or outage leaves the installed app usable.
        return empty(503);
      }
    },
  };
}
