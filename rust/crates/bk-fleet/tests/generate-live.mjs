// Golden for `live_endpoints.rs`: the address checks and the offer exchange of live-endpoints.mjs. Imported by generate.mjs.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desk = join(here, "../../../../desktop/desktop");
const L = await import(join(desk, "live-endpoints.mjs"));
const plain = (value) => (value === undefined ? null : JSON.parse(JSON.stringify(value)));
const run = (fn) => { try { return { ok: plain(fn()) }; } catch (error) { return { error: String(error.message) }; } };
const runAsync = async (fn) => { try { return { ok: plain(await fn()) }; } catch (error) { return { error: String(error.message) }; } };

const hosts = [
  "api.openai.com", "api.openai.com:443", "api.openai.com:8443", "user@api.openai.com", "user:pw@api.openai.com", "API.OpenAI.com", "evil.com", "api.openai.com.evil.com", "openai.com",
  "my-res.openai.azure.com", "My-Res.cognitiveservices.azure.com", "x.services.ai.azure.com", "-bad.openai.azure.com", "a.b.openai.azure.com", "res.openai.azure.com.evil.io", "_x.openai.azure.com",
  "generativelanguage.googleapis.com", "api.elevenlabs.io", "voice.elevenlabs.io", "a.b.elevenlabs.io", "elevenlabs.io", "xelevenlabs.io", "ünï.elevenlabs.io",
];
const paths = ["", "/v1/realtime", "/v1/realtime/calls", "/x/realtime/calls?model=m", "/realtime/calls/", "/ws?key=1#f"];
// `HOSTS[provider]` is not an own-property lookup, so providerAddress("constructor", …) is true and ("__proto__", …) throws;
// checkSession guards with Object.hasOwn first, so this is only reachable by a direct call. Not in the golden; the report names it.
const providers = ["openai", "azure", "gemini", "elevenlabs", "other"];
const addresses = [];
for (const scheme of ["wss", "https", "ws"]) for (const host of hosts) addresses.push(`${scheme}://${host}`);
for (const host of hosts.slice(0, 12)) addresses.push(`https://${host}/v1/realtime/calls`);
addresses.push("not a url", "", "wss://", "//api.openai.com", "wss:api.openai.com", "WSS://API.OPENAI.COM/x", "https://[::1]/x", "wss://api.openai.com:/x");
// One row per address and scheme: the answer of each provider, in the order of `providers`, as 1 or 0.
const provider_address = [];
for (const address of addresses) for (const scheme of ["wss:", "https:"]) {
  provider_address.push([address, scheme, providers.map((provider) => (L.providerAddress(provider, address, scheme) ? "1" : "0")).join("")]);
}
for (const address of [undefined, null, 5, {}, [], true]) provider_address.push([plain(address), "wss:", providers.map((provider) => (L.providerAddress(provider, address, "wss:") ? "1" : "0")).join("")]);

const azure = "https://my-res.openai.azure.com";
const sessions = [];
const add = (session, webrtc, azureOrigin) => sessions.push({ session: plain(session), webrtc, azureOrigin: azureOrigin ?? null, out: ((r) => (r.ok ? 1 : r.error === L.WRONG_PLACE ? 0 : r.error))(run(() => L.checkSession(session, { webrtc, azureOrigin }))) });
const openai = { id: "s1", provider: "openai", kind: "openai-ws", url: "wss://api.openai.com/v1/realtime?model=x", token: "t", calls: "https://api.openai.com/v1/realtime/calls" };
const variants = [
  openai, { ...openai, token: "" }, { ...openai, token: 5 }, { ...openai, token: undefined }, { ...openai, kind: "gemini-ws" }, { ...openai, provider: "other" }, { ...openai, url: "wss://evil.com/x" }, { ...openai, url: "ws://api.openai.com/x" },
  { ...openai, calls: "https://api.openai.com/v1/other" }, { ...openai, calls: "https://api.openai.com/v1/realtime/calls?x=1" }, { ...openai, calls: "https://evil.com/realtime/calls" }, { ...openai, calls: "http://api.openai.com/realtime/calls" },
  { ...openai, calls: undefined }, { ...openai, calls: "not a url" }, { ...openai, calls: "https://u:p@api.openai.com/realtime/calls" },
  { id: "g", provider: "gemini", kind: "gemini-ws", url: "wss://generativelanguage.googleapis.com/ws/x?key=1" }, { id: "g", provider: "gemini", kind: "openai-ws", url: "wss://generativelanguage.googleapis.com/ws", token: "t" },
  { id: "e", provider: "elevenlabs", kind: "elevenlabs-ws", url: "wss://api.elevenlabs.io/v1/convai" }, { id: "e", provider: "elevenlabs", kind: "elevenlabs-ws", url: "wss://api.elevenlabs.io.evil.com/v1" },
  { id: "a", provider: "azure", kind: "openai-ws", url: "wss://my-res.openai.azure.com/openai/realtime", token: "t", calls: azure + "/openai/v1/realtime/calls" },
  { id: "a", provider: "azure", kind: "openai-ws", url: "wss://other.openai.azure.com/openai/realtime", token: "t", calls: "https://other.openai.azure.com/openai/v1/realtime/calls" },
  { id: "a", provider: "azure", kind: "openai-ws", url: "wss://my-res.openai.azure.com/openai/realtime", token: "t", calls: "https://other.openai.azure.com/realtime/calls" },
  null, undefined, 5, "x", [], {}, { provider: "constructor" }, { provider: "__proto__", kind: "x" },
];
for (const session of variants) for (const webrtc of [false, true]) for (const origin of [undefined, azure, azure + "/", "http://my-res.openai.azure.com", "https://MY-RES.openai.azure.com"]) {
  if (origin !== undefined && session?.provider !== "azure") continue;
  add(session, webrtc, origin);
}

const exchanges = [];
const fetcher = (reply) => async (url, options) => {
  const seen = { url, method: options.method, auth: options.headers.Authorization, redirect: options.redirect, sdp: options.body.get("sdp") };
  fetcher.last = seen;
  if (reply instanceof Error) throw reply;
  return { ok: reply.ok, status: reply.status, text: async () => reply.text, headers: { get: (name) => (name === "location" ? reply.location : null) } };
};
const sdps = ["v=0\r\no=- 1", "v=0", "x=0", "", "v=0" + "a".repeat(100_000), "v=0" + "a".repeat(99_996), 5];
const replies = [
  { ok: true, status: 201, text: "v=0\r\nanswer", location: "/v1/realtime/calls/rtc_abc123" }, { ok: true, status: 201, text: "v=0\r\nanswer", location: "https://api.openai.com/v1/realtime/calls/rtc_a.b-c?x=1/y" },
  { ok: true, status: 200, text: "v=0", location: "/v1/realtime/calls/" }, { ok: true, status: 200, text: "v=0", location: "/v1/realtime/calls/bad id" }, { ok: true, status: 200, text: "v=0", location: "x".repeat(101) },
  { ok: true, status: 200, text: "v=0", location: "" }, { ok: true, status: 200, text: "v=0" }, { ok: true, status: 200, text: "v=0", location: "?x=1" }, { ok: true, status: 200, text: "v=0", location: "/calls/ünï" },
  { ok: false, status: 401, text: "no" }, { ok: false, status: 500, text: "v=0" }, { ok: true, status: 200, text: "nope" }, { ok: true, status: 200, text: "" }, new Error("fetch failed"),
];
for (const session of [openai, { ...openai, id: undefined }, { ...openai, id: 7 }, { ...openai, provider: "other" }, variants[19]]) for (const sdp of sdps) for (const reply of replies) {
  if (session !== openai && (sdp !== sdps[0] || reply !== replies[0] && reply !== replies[9])) continue;
  const out = await runAsync(() => L.exchangeOffer(session, sdp, fetcher(reply), { azureOrigin: azure }));
  exchanges.push({ session: plain(session), sdp: typeof sdp === "string" && sdp.length > 200 ? { repeat: "a", from: sdp.slice(0, 3), total: sdp.length } : sdp, reply: reply instanceof Error ? { fail: reply.message } : reply, out, sent: out.ok || out.error?.startsWith("The voice provider") || out.error === "fetch failed" ? plain(fetcher.last && { ...fetcher.last, sdp: fetcher.last.sdp.length }) : null });
  fetcher.last = undefined;
}

const out = { wrongPlace: L.WRONG_PLACE, providers, providerAddress: provider_address, sessions, exchanges };
const text = JSON.stringify(out);
writeFileSync(join(here, "golden/live.json"), text);
console.log("live.json", Math.round(text.length / 1024), "KB", provider_address.length, sessions.length, exchanges.length);
