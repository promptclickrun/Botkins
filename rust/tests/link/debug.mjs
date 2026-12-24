import { startRust } from "../parity/lib.mjs";
import { LinkClient, pair, parsePairingUrl } from "../../../desktop/desktop/remote/link-client.mjs";
const t = Date.now(); const say = (...a) => console.log(((Date.now() - t) / 1000).toFixed(2), ...a);
const host = await startRust({ env: { BOTKINS_LOG: "debug" } });
say("started", host.port);
const loud = async (url, init) => { say("→", url, init?.method, init?.body?.length ?? ""); try { const r = await fetch(url, init); say("←", r.status, r.headers.get("content-type")); return r; } catch (e) { say("✗", e.message, e.cause?.code ?? ""); throw e; } };
try {
  const target = parsePairingUrl(host.url);
  const pairing = await pair(loud, { ...target, hosts: ["127.0.0.1:" + host.port] }, { name: "Debug phone", platform: "ios" });
  say("paired", Object.keys(pairing).join(" "));
  const parts = {};
  const client = new LinkClient(pairing, { fetch: loud, onParts: (next) => { say("parts", Object.keys(next).join(" ")); Object.assign(parts, next); }, onState: (s) => say("state", JSON.stringify(s)) });
  const orig = client.request.bind(client);
  client.request = async (...a) => { try { const r = await orig(...a); say("answer", a[0], JSON.stringify(r)?.slice(0, 600)); return r; } catch (e) { say("request failed", a[0], JSON.stringify(a[1]).slice(0, 700), e); throw e; } };
  client.start();
  await new Promise((r) => setTimeout(r, 2500));
  client.stop();
} catch (error) { console.error(error); }
say("stop"); await host.stop(); say("stopped");
console.log(host.log().split('\n').filter((l) => !l.includes('hyper_util') && !l.includes('rustls')).join('\n').slice(-3000));
process.exit(0);
