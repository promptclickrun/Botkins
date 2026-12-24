// Golden for `view.rs`: the pure parts of remotehosts.mjs. Imported by generate.mjs.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desk = join(here, "../../../../desktop/desktop");
const R = await import(join(desk, "remotehosts.mjs"));
const plain = (value) => (value === undefined ? null : JSON.parse(JSON.stringify(value)));
const run = (fn) => { try { return { ok: plain(fn()) }; } catch (error) { return { error: String(error.message) }; } };

const messages = [
  "That chat belongs to the owner or another member.", "  That chat belongs to the owner or another member.  ", "unknown chat abc", "Unknown chat", "unknown chat flag", "unknown chat   flag x", "unknown chatty",
  "unknown chat flagship", "Unknown Chat FLAG", "the chat is gone", "chat 5 no longer exists", "Chat not found", "no chat here is available", "chat no longer available.", "this chatter is gone",
  "chat\nnot found", "chat x\ngone", "", "   ", "something else", "Chat is no longer available", "CHAT X NOT FOUND", "chatgone", "unknown chat\nflag", "unknown chat\u00a0flag",
];
const prefs = [
  { appearance: { a: 1 }, background: "x", onboarded: true, other: 1 }, {}, null, [1, 2], "abc", { sidebar: 1 }, { quickChat: null, holdDictate: false }, { z: 1, appearance: null }, { chatDisplay: { work: "off" }, usageViews: [] },
];
const own = [
  undefined, null, {}, { background: "b", onboarded: false }, { appearance: { x: 1, y: 2 }, chatDisplay: { work: "full" }, sidebar: { w: 1 }, taskFilters: null }, { quickChat: null, holdDictate: 0, appearance: "text" },
];
const settingsOf = [undefined, {}, { appearance: { y: 9, z: 1 }, sidebar: "theirs", background: "theirs" }, { chatDisplay: "str" }, { chatDisplay: null, appearance: [1] }];

function withEnv(env, fn) {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (key.startsWith("BOTKINS_PEER")) delete process.env[key];
  Object.assign(process.env, env);
  try { const out = fn(); if (out && typeof out === "object") { const { adapter, ...rest } = out; return { ...rest, adapter: adapter ? true : undefined }; } return out; } finally { for (const key of Object.keys(process.env)) delete process.env[key]; Object.assign(process.env, saved); }
}
const chat = (id, extra = {}) => ({ id, title: "Chat " + id, botId: "b1", ...extra });
const snaps = {
  empty: {},
  basic: {
    settings: { theme: "dark", appearance: { mode: "x" } }, bots: [{ id: "b1", hidden: false }], sections: [{ id: "s" }],
    chats: [chat("c1"), chat("c2", { messages: ["old"], loaded: "old" }), chat("c3")],
    "chat:c1": { messages: [{ id: "m1" }, { id: "m2" }], from: 3, total: 40, runs: [{ id: "r1", chatId: "c1", status: "Working" }, { id: "r9", chatId: "c1" }], pane: { open: 1 }, todos: [1] },
    "chat:c2": { messages: [], total: 0 }, "chat:c3": { runs: [{ id: "r3" }], from: 0 },
    "run:c1": { id: "r1", chatId: "c1", status: "Working", steps: [1] }, "run:c2": { id: "" }, "run:c3": { id: "r7", chatId: "c3" },
    "context:c1": { used: 1 }, "context:c2": null, "context:c3": 0,
    runs: [{ id: "r1", chatId: "c1" }, { id: "r2" }, { id: "r3" }], live: { streams: { c1: "x" }, requests: [{ chatId: "c1" }], typing: { a: 1 }, queued: {} },
    phones: { p1: { name: "Phone", kind: "phone", platform: "ios", push: { routines: true } }, g: { kind: "gadget", name: "G" }, b: { kind: "browser" }, p2: { name: "Old", push: { routines: "yes" } }, p3: {} },
    team: { team: { name: "T" } }, tasks: [{ id: "t" }], workflows: null, mcp: [{ id: "m" }], skills: { folders: ["a"] }, templates: [], revs: { wiki: 4, artifacts: 5, hooks: 6, providers: 7, feedBrief: 8 },
    panels: [1], board: [2], spaces: [{ id: "sp" }], chatSections: [], childWork: [], proactive: { on: true }, improvement: { hostId: "h" },
    meta: { you: { kind: "owner", admin: true }, capabilities: ["continuous-improvement-v1"], name: "N" },
  },
  member: { meta: { you: { kind: "member", admin: true }, capabilities: ["continuous-improvement-v1"] }, improvement: { hostId: "h" }, revs: { hooks: "6", feedBrief: null, providers: 0 }, phones: [{ name: "a" }, { kind: "gadget" }], chats: [], runs: [{ id: "x" }], live: null },
  odd: { chats: [{ id: 1 }, {}, { id: "c" }], "chat:1": { messages: [1], runs: [{ id: "a" }] }, "chat:undefined": { messages: [2] }, runs: [{}, { id: "a" }, { id: 1 }], "run:c": { id: 3 }, phones: "x", chatSections: "x", childWork: {}, spaces: null, revs: { hooks: Infinity, feedBrief: 0 }, meta: { you: { kind: "owner", admin: "yes" } }, improvement: 0 },
  // What a host sends that says only whether there is text (quietLive), and values that are no text at all.
  quiet: { live: { streams: { a: true, b: false, c: "words", d: 1, e: null, f: { x: 1 } }, thinking: { a: true, b: false, c: "hm", d: 1, e: null, f: { x: 1 } } } },
  strange: { live: { streams: ["x", true], thinking: 5 } },
  detail: { chats: [chat("a")], "chat:a": { messages: [{ id: 1 }], runs: [{ id: "r1", v: 1 }] }, "run:a": { id: "r1", v: 2 }, runs: [{ id: "r1", v: 0 }, { id: "r2" }] },
};
const ownSets = [undefined, {}, { background: "x", appearance: { q: 1 } }];

const P = await import(join(desk, "remote/peer-node.mjs"));
const envs = [
  {}, { BOTKINS_PEER: "off" }, { BOTKINS_PEER: " No " }, { BOTKINS_PEER: "1" }, { BOTKINS_PEER_DEFAULT_STUN: "false" }, { BOTKINS_PEER_ICE_POLICY: " relay " }, { BOTKINS_PEER_ICE_POLICY: "other" },
  { BOTKINS_PEER_ICE_SERVERS: '[{"urls":"stun:a"}]', BOTKINS_PEER_STUN: "stun:b" }, { BOTKINS_PEER_ICE_SERVERS: "{bad", BOTKINS_PEER_STUN: "stun:b" }, { BOTKINS_PEER_ICE_SERVERS: '{"a":1}' },
  { BOTKINS_PEER_STUN: "stun:a, stun:b ,," }, { BOTKINS_PEER_TURN: "turn:x", BOTKINS_PEER_TURN_USER: "u", BOTKINS_PEER_TURN_CREDENTIAL: "c" }, { BOTKINS_PEER_TURN: "turn:x", BOTKINS_PEER_TURN_USER: "" },
  { BOTKINS_PEER_STUN: "stun:a", BOTKINS_PEER_TURN: "turn:x,turn:y", BOTKINS_PEER_ICE_POLICY: "all", BOTKINS_PEER: "false", BOTKINS_PEER_DEFAULT_STUN: "0" }, { BOTKINS_PEER_ICE_SERVERS: "   " },
];
const peerOptions = [undefined, false, {}, { fromEnv: false }, { enabled: false }, { iceTransportPolicy: "relay", fromEnv: false, extra: 1 }, { enabled: true, iceServers: [] }, null];
const golden = {
  peer: {
    env: envs.map((env) => ({ env, out: plain(P.nodePeerConfigFromEnv(env)) })),
    choice: envs.flatMap((env) => peerOptions.map((options) => ({ env, options: plain(options), out: plain(withEnv(env, () => (options === false ? P.nodePeerOptions(false) : P.nodePeerOptions({ ...(options ?? {}), RTCPeerConnection: class {} })))) }))),
  },
  here: [...R.HERE], linkNames: R.REMOTE_LINK_NAMES, synced: R.SYNCED_SETTINGS,
  skipped: messages.map((m) => [m, R.isSkippedMarkReadError(m)]),
  split: prefs.map((p) => ({ patch: plain(p), out: plain(R.splitPreferences(p)) })),
  window: settingsOf.flatMap((s) => own.map((o) => ({ parts: plain(s === undefined ? {} : { settings: s }), own: plain(o), out: run(() => R.windowPreferences(s === undefined ? {} : { settings: s }, o)) }))),
  snapshots: Object.fromEntries(Object.entries(snaps).map(([name, parts]) => [name, { parts: plain(parts), outs: ownSets.map((o) => run(() => R.snapshotOf(plain(parts), o))) }])),
  ownSets: ownSets.map(plain),
};
writeFileSync(join(here, "golden/view.json"), JSON.stringify(golden));
console.log("view written");
