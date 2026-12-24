// Writes tests/golden/*.json from the real desktop/link/peer.mjs. Run from the repository root:
//   node rust/crates/bk-peer/tests/generate.mjs
// The Rust tests replay these files; they never run JavaScript themselves.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../../..");
const peer = await import(pathToFileURL(join(root, "desktop/desktop/link/peer.mjs")).href);
const out = join(here, "golden");
mkdirSync(out, { recursive: true });

const attempt = (fn) => {
  try {
    return { ok: fn() ?? null };
  } catch (error) {
    return { error: String(error.message) };
  }
};
const hex = (buf) => Buffer.from(buf).toString("hex");
// A long string is written as { "$rep": [head, unit, count, tail] } to keep the files small; the Rust tests expand it.
const reps = new Map();
const rep = (unit, n, head = "", tail = "") => {
  const text = head + unit.repeat(n) + tail;
  reps.set(text, { $rep: [head, unit, n, tail] });
  return text;
};
const write = (name, value) => writeFileSync(join(out, name + ".json"), JSON.stringify(value, (_key, item) => (typeof item === "string" && item.length >= 100 && reps.has(item) ? reps.get(item) : item)));
const payload = (len, seed) => Buffer.from(Array.from({ length: len }, (_, i) => (i * 7 + seed) & 255));

// ---------- ICE ----------
const long = (n) => rep("a", n);
const urls = [
  "stun:stun.example.org", "stun:stun.example.org:3478", "STUN:Stun.Example.org:3478", "stuns:h:5349", "turn:t.example.org:3478?transport=udp",
  "turns:t.example.org:5349?transport=tcp", "turn:t.example.org?transport=sctp", "stun:[2001:db8::1]:3478", "stun:[2001:db8::1]", "stun:[zz]:1",
  "stun:host:0", "stun:host:65535", "stun:host:65536", "stun:host:99999", "stun:host:123456", "stun:", "stun:host:", "http://example.org", "example.org",
  "  stun:padded.example.org  ", "stun:ex\u0000ample.org", "stun:ex\u007fample", "stun:exa mple", rep("a", 253, "stun:"), rep("a", 254, "stun:"), rep("a", 256, "stun:"),
  "stun:h\u00e9llo.org", "stun:h:\u0663\u0663", "", "   ", 5, null, true, ["x"], { a: 1 }, "stun:a?transport=udp&x=1", "turn:u@host", "stun:a.b-c.d_e",
  "stun:host:1\n", "\u00a0stun:nbsp.example.org", "\ufeffstun:bom.example.org",
];
const entries = [];
for (const url of urls) {
  entries.push([{ urls: url }], [{ urls: [url] }], [{ url }]);
}
const servers = [
  [], [{ urls: ["stun:a", "stun:b"] }], [{ urls: [] }], [{ urls: Array.from({ length: 8 }, (_, i) => "stun:h" + i) }], [{ urls: Array.from({ length: 9 }, (_, i) => "stun:h" + i) }],
  Array.from({ length: 8 }, (_, i) => ({ urls: "stun:s" + i })), Array.from({ length: 9 }, (_, i) => ({ urls: "stun:s" + i })),
  [{ urls: "turn:t", username: "u", credential: "c" }], [{ urls: "turn:t", username: "u" }], [{ urls: "turn:t", credential: "c" }],
  [{ urls: "stun:s", username: "u" }], [{ urls: "stun:s", credential: "c" }], [{ urls: "stun:s", username: "", credential: null }],
  [{ urls: ["stun:s", "turn:t"], username: "u", credential: "c" }], [{ urls: "turn:t", username: 5 }], [{ urls: "turn:t", credential: ["x"] }],
  [{ urls: "turn:t", username: long(512), credential: "c" }], [{ urls: "turn:t", username: long(513), credential: "c" }], [{ urls: "turn:t", username: "u\u0001", credential: "c" }],
  [{ urls: "turn:t", username: "\u00e9\u00e9", credential: "c\n" }], [{ urls: "turn:t", username: "u", credential: "c", extra: 1 }], [{ urls: "stun:a", url: "stun:b" }],
  [{ url: ["stun:a"] }], [{ urls: 5, url: "stun:b" }], [{}], [null], [[]], ["stun:a"], [5], null, {}, "stun:a", 5, undefined, [{ urls: "stun:a" }, 5],
  [{ urls: "stun:a" }, { urls: "turn:t", username: "u", credential: "c" }],
].map((value) => (value === undefined ? { missing: true } : { value }));
const iceServers = [...entries.map((value) => ({ value })), ...servers].map((item) => {
  const input = item.missing ? null : item.value;
  return { input, ...attempt(() => peer.cleanIceServers(item.missing ? undefined : item.value)) };
});
// `undefined` is not JSON: that case is the same as null for the Rust side (neither is a list).
write("ice-servers", iceServers);

const envs = [
  {}, { BOTKINS_PEER: "0" }, { BOTKINS_PEER: "false" }, { BOTKINS_PEER: " Off " }, { BOTKINS_PEER: "NO" }, { BOTKINS_PEER: "1" }, { BOTKINS_PEER: "" }, { BOTKINS_PEER: "nope" },
  { BOTKINS_PEER_DEFAULT_STUN: "no" }, { BOTKINS_PEER_DEFAULT_STUN: "yes" }, { BOTKINS_PEER_DEFAULT_STUN: " 0 " },
  { BOTKINS_PEER_ICE_POLICY: "relay" }, { BOTKINS_PEER_ICE_POLICY: " all " }, { BOTKINS_PEER_ICE_POLICY: "RELAY" }, { BOTKINS_PEER_ICE_POLICY: "nope" }, { BOTKINS_PEER_ICE_POLICY: "   " },
  { BOTKINS_PEER_ICE_SERVERS: '[{"urls":"stun:a"}]' }, { BOTKINS_PEER_ICE_SERVERS: ' [{"urls":["stun:a","turn:t"],"username":"u","credential":"c"}] ' },
  { BOTKINS_PEER_ICE_SERVERS: "not json" }, { BOTKINS_PEER_ICE_SERVERS: "{}" }, { BOTKINS_PEER_ICE_SERVERS: "[]" }, { BOTKINS_PEER_ICE_SERVERS: "   " },
  { BOTKINS_PEER_ICE_SERVERS: '[{"urls":"http://x"}]', BOTKINS_PEER_STUN: "stun:ignored" },
  { BOTKINS_PEER_ICE_SERVERS: '[{"urls":"stun:a"}]', BOTKINS_PEER_STUN: "stun:ignored", BOTKINS_PEER_ICE_POLICY: "relay" },
  { BOTKINS_PEER_STUN: "stun:a, stun:b ,," }, { BOTKINS_PEER_STUN: " , " }, { BOTKINS_PEER_STUN: "bad" },
  { BOTKINS_PEER_TURN: "turn:t:3478" }, { BOTKINS_PEER_TURN: "turn:t", BOTKINS_PEER_TURN_USER: "u", BOTKINS_PEER_TURN_CREDENTIAL: "c" },
  { BOTKINS_PEER_TURN: "turn:t", BOTKINS_PEER_TURN_USER: "u" }, { BOTKINS_PEER_TURN: "stun:t", BOTKINS_PEER_TURN_USER: "u" },
  { BOTKINS_PEER_STUN: "stun:a", BOTKINS_PEER_TURN: "turn:t,turns:t2", BOTKINS_PEER_TURN_USER: "u", BOTKINS_PEER_TURN_CREDENTIAL: "c", BOTKINS_PEER: "false", BOTKINS_PEER_DEFAULT_STUN: "0" },
  { BOTKINS_PEER_TURN_USER: "u" },
];
write("ice-env", envs.map((env) => ({ env, ...attempt(() => peer.peerConfigFromEnv(env)) })));

const relays = [undefined, null, "", "https://relay.botkins.app", "https://relay.botkins.app/", "HTTPS://RELAY.BOTKINS.APP", "https://relay.botkins.app:443", "https://relay.botkins.app/x",
  "https://relay.botkins.app?x=1", "https://relay.botkins.app#h", "http://relay.botkins.app", "https://user@relay.botkins.app", "https://relay.example.org", "not a url", "wss://relay.botkins.app", 5];
const base = [
  {}, { enabled: false }, { enabled: null }, { enabled: 0 }, { enabled: "yes" }, { iceTransportPolicy: "relay" }, { iceTransportPolicy: "all" }, { iceTransportPolicy: "" }, { iceTransportPolicy: null },
  { iceTransportPolicy: "bad" }, { iceTransportPolicy: 5 }, { iceServers: [] }, { iceServers: null }, { iceServers: [{ urls: "stun:a" }] }, { iceServers: [{ urls: "turn:t", username: "u", credential: "c" }], iceTransportPolicy: "relay" },
  { iceServers: "x" }, { iceServers: [{ urls: "http://x" }] }, { stun: "stun:a" }, { stun: "stun:a,stun:b" }, { stun: ["stun:a", "stun:b"] }, { stun: [] }, { stun: "" }, { stun: null }, { stun: 5 }, { stun: {} },
  { turn: "turn:t" }, { turn: ["turn:t", "turns:t2"] }, { turn: { urls: "turn:t", username: "u", credential: "c" } }, { turn: [{ urls: "turn:t" }, "turn:u"] }, { turn: 5 }, { turn: [5] }, { turn: [[]] },
  { turn: true }, { turn: false }, { turn: null }, { turn: 0 }, { turn: "" }, { turn: [null] }, { stun: "stun:a", turn: "turn:t" }, { stun: "bad" }, { turn: "bad" }, { stun: "stun:a", turn: { urls: "stun:x", username: "u" } },
  { iceServers: [{ urls: "stun:x" }], stun: "stun:ignored" }, { iceServers: null, stun: "stun:a" }, { allowDefaultStun: false }, { allowDefaultStun: null }, { allowDefaultStun: 0 }, { allowDefaultStun: true },
];
const resolve = [];
for (const options of base) {
  for (const relayEnabled of [undefined, false, true]) {
    for (const relayUrl of options.relayAll ? relays : [undefined, "https://relay.botkins.app", "https://relay.example.org"]) {
      resolve.push({ ...options, ...(relayEnabled === undefined ? {} : { relayEnabled }), ...(relayUrl === undefined ? {} : { relayUrl }) });
    }
  }
}
for (const relayUrl of relays) {
  for (const relayEnabled of [true, 1, "x", 0]) resolve.push({ relayEnabled, ...(relayUrl === undefined ? {} : { relayUrl }) });
  resolve.push({ relayEnabled: true, allowDefaultStun: false, ...(relayUrl === undefined ? {} : { relayUrl }) });
  resolve.push({ relayEnabled: true, iceTransportPolicy: "relay", ...(relayUrl === undefined ? {} : { relayUrl }) });
}
write("ice-resolve", resolve.map((options) => ({ options: JSON.parse(JSON.stringify(options)), ...attempt(() => peer.resolveHostIceServers(JSON.parse(JSON.stringify(options)))) })));

// ---------- chunks ----------
const encodeCases = [
  [1, 0, 16384, 3], [1, 1, 16384, 3], [7, 10, 4, 1], [7, 12, 4, 2], [0xffffffff, 100, 33, 5], [0x100000000, 20, 8, 6], [-1, 20, 8, 6], [65536, 16384, 16384, 9], [65536, 16385, 16384, 9],
  [3, 40000, 16384, 11], [9, 3 * 16384, 16384, 4], [9, 3 * 16384 + 1, 16384, 4], [2, 50, 1, 8], [2, 2000, undefined, 2],
].map(([msgId, len, max, seed]) => {
  const bytes = payload(len, seed);
  const frames = peer.encodeChunkFrames(msgId, bytes, max);
  return { msgId, len, seed, max: max ?? null, count: frames.length, headers: frames.map((f) => hex(f.subarray(0, 10))), sizes: frames.map((f) => f.length), sha: createHash("sha256").update(Buffer.concat(frames)).digest("hex") };
});
encodeCases.push({ msgId: 1, len: peer.MAX_PEER_FRAME, seed: 0, max: null, ...attempt(() => peer.encodeChunkFrames(1, Buffer.alloc(peer.MAX_PEER_FRAME), 16384).length) });
encodeCases.push({ msgId: 1, len: peer.MAX_PEER_FRAME + 1, seed: 0, max: null, ...attempt(() => peer.encodeChunkFrames(1, Buffer.alloc(peer.MAX_PEER_FRAME + 1), 16384).length) });
write("chunks-encode", encodeCases);

const pk = (flags, msgId, total, body = Buffer.alloc(0), reserved = 0) => {
  const b = Buffer.alloc(10 + body.length);
  b[0] = flags;
  b.writeUInt32BE(msgId, 1);
  b.writeUInt32BE(total, 5);
  b[9] = reserved;
  body.copy(b, 10);
  return b;
};
const F = 1, L = 2;
const body = (n, seed = 0) => payload(n, seed);
const frames = (msgId, len, max, seed) => peer.encodeChunkFrames(msgId, payload(len, seed), max);
const scripts = {
  "single": [frames(1, 5, 16, 1)[0]],
  "empty single": [pk(F | L, 1, 0)],
  "multi in order": frames(2, 50, 16, 2),
  "two messages interleaved": (() => { const a = frames(3, 40, 16, 1), b = frames(4, 40, 16, 2); return [a[0], b[0], a[1], b[1], a[2], b[2]]; })(),
  "short header": [Buffer.alloc(9)],
  "empty packet": [Buffer.alloc(0)],
  "bad flags": [pk(4, 1, 0, body(0))],
  "bad flags 0x80": [pk(0x80 | F | L, 1, 0)],
  "reserved byte": [pk(F | L, 1, 0, Buffer.alloc(0), 1)],
  "oversize total": [pk(F, 1, peer.MAX_PEER_FRAME + 1, body(10))],
  "total at limit": [pk(F, 1, peer.MAX_PEER_FRAME, body(10))],
  "oversize chunk": [pk(F | L, 1, 16385, body(16385))],
  "chunk at limit": [pk(F | L, 1, 16384, body(16384))],
  "mismatched single": [pk(F | L, 1, 5, body(4))],
  "single repeats pending id": [pk(F, 1, 10, body(4)), pk(F | L, 1, 3, body(3))],
  "duplicate first": [pk(F, 1, 10, body(4)), pk(F, 1, 10, body(4))],
  "first bigger than total": [pk(F, 1, 3, body(4))],
  "continuation without first": [pk(0, 1, 10, body(4))],
  "continuation wrong total": [pk(F, 1, 10, body(4)), pk(0, 1, 11, body(2))],
  "continuation overruns": [pk(F, 1, 10, body(4)), pk(0, 1, 10, body(4)), pk(0, 1, 10, body(4))],
  "repeated middle then last": (() => { const p = frames(1, 12, 4, 1); return [p[0], p[1], p[1], p[2]]; })(),
  "last too early": [pk(F, 1, 10, body(4)), pk(L, 1, 10, body(2))],
  "finish exact then reuse id": (() => { const p = frames(1, 8, 4, 1); return [...p, ...p]; })(),
  "17 pending": Array.from({ length: 17 }, (_, i) => pk(F, i + 1, 100, body(10))),
  "16 pending": Array.from({ length: 16 }, (_, i) => pk(F, i + 1, 100, body(10))),
  "16 MiB buffered": [pk(F, 1, 8 * 1024 * 1024, body(100)), pk(F, 2, 8 * 1024 * 1024, body(100)), pk(F, 3, 1, body(1))],
  "just over 16 MiB": [pk(F, 1, 8 * 1024 * 1024, body(100)), pk(F, 2, 8 * 1024 * 1024 - 1, body(100)), pk(F, 3, 2, body(1))],
  "recovers after a refusal": [pk(F, 1, 10, body(4)), pk(0, 9, 5, body(1)), pk(0, 1, 10, body(4)), pk(L, 1, 10, body(2))],
  "id zero and max": [pk(F | L, 0, 2, body(2)), pk(F | L, 0xffffffff, 2, body(2))],
};
write("chunks-assemble", Object.entries(scripts).map(([name, packets]) => {
  const assembler = new peer.ChunkAssembler();
  const results = packets.map((packet) => attempt(() => { const frame = assembler.push(packet); return frame === null ? null : hex(frame); }));
  return { name, packets: packets.map(hex), results };
}));

// ---------- offers, candidates and the host's own answers ----------
const sdp = "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-\r\n";
const cand = (candidate, extra = {}) => ({ candidate, ...extra });
const offers = [
  null, [], "x", 5, {}, { type: "offer" }, { sdp }, { type: "answer", sdp }, { type: "offer", sdp }, { type: "offer", sdp: 5 }, { type: "offer", sdp: "v=0" }, { type: "offer", sdp: "v=0\r\ns=-" + "x".repeat(10) },
  { type: "offer", sdp: rep("x", 64 * 1024 - 3, "", "v=0") }, { type: "offer", sdp: rep("x", 64 * 1024 - 2, "", "v=0") }, { type: "offer", sdp: "a".repeat(20) },
  { type: "offer", sdp, candidates: [] }, { type: "offer", sdp, candidates: null }, { type: "offer", sdp, candidates: "x" }, { type: "offer", sdp, candidates: {} },
  { type: "offer", sdp, candidates: Array.from({ length: 32 }, (_, i) => cand("candidate:" + i)) }, { type: "offer", sdp, candidates: Array.from({ length: 33 }, (_, i) => cand("candidate:" + i)) },
  { type: "offer", sdp, candidates: [cand("candidate:1 1 udp 1 1.2.3.4 5 typ host", { sdpMid: "0", sdpMLineIndex: 0 })] },
  { type: "offer", sdp, candidates: [cand("c", { sdpMid: null, sdpMLineIndex: null })] }, { type: "offer", sdp, candidates: [cand("c", { sdpMid: null })] }, { type: "offer", sdp, candidates: [cand("c", { sdpMLineIndex: null })] },
  { type: "offer", sdp, candidates: [cand("c", { sdpMid: 5 })] }, { type: "offer", sdp, candidates: [cand("c", { sdpMid: rep("m", 64) })] }, { type: "offer", sdp, candidates: [cand("c", { sdpMid: rep("m", 65) })] },
  { type: "offer", sdp, candidates: [cand("c", { sdpMid: "m\u0000" })] }, { type: "offer", sdp, candidates: [cand("c", { sdpMLineIndex: 64 })] }, { type: "offer", sdp, candidates: [cand("c", { sdpMLineIndex: 65 })] },
  { type: "offer", sdp, candidates: [cand("c", { sdpMLineIndex: -1 })] }, { type: "offer", sdp, candidates: [cand("c", { sdpMLineIndex: 1.5 })] }, { type: "offer", sdp, candidates: [cand("c", { sdpMLineIndex: "1" })] },
  { type: "offer", sdp, candidates: [cand("")] }, { type: "offer", sdp, candidates: [cand(""), cand("keep")] }, { type: "offer", sdp, candidates: [cand(rep("x", 1024))] }, { type: "offer", sdp, candidates: [cand(rep("x", 1025))] },
  { type: "offer", sdp, candidates: [cand("a\nb")] }, { type: "offer", sdp, candidates: [cand("a\u007fb")] }, { type: "offer", sdp, candidates: [cand("caf\u00e9"), cand(rep("\ud83d\ude00", 512)), cand(rep("\ud83d\ude00", 513))] },
  { type: "offer", sdp, candidates: [5] }, { type: "offer", sdp, candidates: [null] }, { type: "offer", sdp, candidates: [[]] }, { type: "offer", sdp, candidates: [{}] }, { type: "offer", sdp, candidates: [{ candidate: 5 }] },
  { type: "offer", sdp, candidates: [cand("ok"), 5] }, { type: "offer", sdp, candidates: [cand("c", { extra: 1, usernameFragment: "u" })] },
];
class FakePc {
  constructor() { this.iceGatheringState = "complete"; this.connectionState = "new"; this.iceConnectionState = "new"; this.added = []; this.localDescription = null; }
  addEventListener() {}
  removeEventListener() {}
  async setRemoteDescription(d) { this.remote = d; }
  async addIceCandidate(c) { this.added.push(c); }
  async createAnswer() { return { type: "answer", sdp: "v=0\r\nanswer" }; }
  async setLocalDescription(d) { this.localDescription = d; }
  async close() {}
}
const session = { id: "s1", deviceId: "d1" };
const offerRows = [];
for (const input of offers) {
  let pc;
  const host = new peer.PeerHost({ fromEnv: false, enabled: true, RTCPeerConnection: class extends FakePc { constructor(config) { super(); pc = this; this.config = config; } }, gatherMs: 0, serve: async () => ({ status: 200, body: Buffer.alloc(0) }) });
  const result = await host.offer(session, input).then((r) => ({ ok: { answer: r.answer, candidates: r.candidates, done: r.done, remote: pc.remote.sdp, added: pc.added } }), (e) => ({ error: String(e.message) }));
  await host.closeAll();
  offerRows.push({ input: input === undefined ? null : input, ...result });
}
write("signal-offers", offerRows);

const hostCases = [
  {}, { enabled: false }, { enabled: true }, { enabled: false, iceServers: [{ urls: "http://bad" }] }, { iceServers: [{ urls: "stun:a" }] }, { iceServers: [{ urls: "turn:t", username: "u", credential: "c" }, { urls: "stun:s" }] },
  { iceServers: [{ urls: "turn:t", username: "u" }] }, { iceServers: [{ urls: "http://bad" }] }, { stun: "stun:a" }, { turn: "turn:t" }, { iceTransportPolicy: "relay" }, { iceTransportPolicy: "bad" }, { iceServers: [{ urls: "stun:a" }], iceTransportPolicy: "relay" },
  { allowDefaultStun: false }, { allowDefaultStun: true },
];
const relayChoices = [null, "https://relay.botkins.app", "https://relay.example.org", "junk"];
const hostRows = [];
for (const options of hostCases) {
  for (const relay of relayChoices) {
    const row = { options, relay };
    try {
      const host = new peer.PeerHost({ fromEnv: false, RTCPeerConnection: FakePc, relay: () => (relay === null ? null : { url: relay }), ...options });
      row.ok = { config: attempt(() => host.config()), status: host.status() };
    } catch (error) {
      row.error = String(error.message);
    }
    hostRows.push(row);
  }
}
write("host-config", hostRows);

// Candidate and close calls, through a host that has one peer.
const calls = [];
{
  const host = new peer.PeerHost({ fromEnv: false, RTCPeerConnection: FakePc, gatherMs: 0, serve: async () => ({ status: 200, body: Buffer.alloc(0) }) });
  const made = await host.offer(session, { type: "offer", sdp });
  const mine = made.peerId;
  const inputs = [
    ["candidate", null], ["candidate", []], ["candidate", "x"], ["candidate", {}], ["candidate", { peerId: "" }], ["candidate", { peerId: 5 }], ["candidate", { peerId: "nope" }], ["candidate", { peerId: mine }],
    ["candidate", { peerId: mine, candidates: [cand("c1")] }], ["candidate", { peerId: mine, candidates: "x" }], ["candidate", { peerId: mine, candidates: [5] }],
    ["close", null], ["close", {}], ["close", { peerId: "" }], ["close", { peerId: "nope" }],
  ];
  for (const [method, input] of inputs) {
    const body = input && input.peerId === mine ? { ...input, peerId: "<mine>" } : input;
    const res = await (method === "candidate" ? host.candidate(session, input) : host.closePeer(session, input)).then((v) => ({ ok: v }), (e) => ({ error: String(e.message) }));
    calls.push({ method, input: body, ...res });
  }
  for (const [method, other] of [["candidate", { id: "s2", deviceId: "d1" }], ["candidate", { id: "s1", deviceId: "d2" }], ["close", { id: "s2", deviceId: "d1" }], ["close", { id: "s1", deviceId: "d2" }]]) {
    const res = await (method === "candidate" ? host.candidate(other, { peerId: mine }) : host.closePeer(other, { peerId: mine })).then((v) => ({ ok: v }), (e) => ({ error: String(e.message) }));
    calls.push({ method, input: { peerId: "<mine>" }, session: other, ...res });
  }
  const res = await host.closePeer(session, { peerId: mine }).then((v) => ({ ok: v }), (e) => ({ error: String(e.message) }));
  calls.push({ method: "close", input: { peerId: "<mine>" }, ...res });
  await host.closeAll();
}
write("signal-calls", calls);
console.log("golden written");
