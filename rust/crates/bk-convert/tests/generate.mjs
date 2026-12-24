// Runs the real JavaScript (node-convert.mjs, zip.mjs) on many inputs and writes what it answered to
// tests/golden/convert.json. Run from rust/crates/bk-convert with: node tests/generate.mjs
//
// Four parts: the pure functions (canonical JSON, manifests, receipts, plans, base64, zip), the
// receiver on a real destination workspace (each answer or refusal in order), and whole conversions
// between two real workspaces with every call and answer between them recorded. The Rust tests replay
// the recorded calls into the Rust receiver and run the Rust job against the recorded answers.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { inflateRawSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../../../../desktop");
const FIXED_NOW = Date.UTC(2026, 0, 15, 12, 30, 45, 123);
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(FIXED_NOW);
    else super(...args);
  }
  static now() {
    return FIXED_NOW;
  }
};
process.env.TZ = "UTC";
console.warn = () => {};
console.error = () => {};

const convert = await import(join(desktop, "desktop/node-convert.mjs"));
const { zip } = await import(join(desktop, "desktop/zip.mjs"));
const { peerCapabilities } = await import(join(desktop, "desktop/remote-teamwork.mjs"));
const { Workspace } = await import(join(desktop, "test/starter.mjs"));
const { fakeClient } = await import(join(desktop, "test/fake-copilot.mjs"));
const { writeProfile } = await import(join(desktop, "desktop/bot-profile-files.mjs"));
const {
  buildConversionPlan,
  canonicalJson,
  computeBundleManifest,
  inspectLocalWorkspace,
  receiveMigration,
  runConversion,
  summarizeJob,
  targetSupportsContinuity,
  bundleHasContinuityData,
  undoConversion,
  verifyTransferReceipt,
  listConversionTargets,
} = convert;

const sha = (value) => createHash("sha256").update(value).digest("hex");
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const record = (fn) => {
  try {
    const out = fn();
    return out === undefined ? {} : { o: clone(out) };
  } catch (error) {
    return { e: String(error?.message ?? error) };
  }
};
const recordAsync = async (fn) => {
  try {
    const out = await fn();
    return out === undefined ? {} : { o: clone(out) };
  } catch (error) {
    return { e: String(error?.message ?? error), ...(error?.code ? { code: error.code } : {}) };
  }
};
const dirs = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "bk-convert-gen-"));
  dirs.push(dir);
  return dir;
};
const golden = { canonical: [], manifests: [], receipts: [], continuity: [], base64: [], zips: [], plans: [], targets: [], receiver: [], runs: [], undo: [] };

// ---- canonical JSON ---------------------------------------------------------------------------------
const canonicalCases = [
  null, true, false, 0, -1, 1.5, 1e21, 1e-7, "a", "é\u0000\u001f\"\\ \u2028😀", [], {}, [1, [2, [3]]], { b: 1, a: 2 }, { a: undefined, b: null },
  { "é": 1, "z": 2, "😀": 3, "\uffff": 4, "10": 5, "2": 6 }, { nested: { z: [{ b: 1, a: 2 }], a: {} } }, [undefined], { a: [undefined, null] }, { a: 1.0, b: 100, c: 123456789012345680000 },
];
for (const input of canonicalCases) golden.canonical.push({ i: input === undefined ? null : input, ...record(() => canonicalJson(input)) });
golden.canonical = golden.canonical.map((entry) => ({ ...entry, o: entry.o ?? null }));
// JSON.parse cannot hold undefined; the cases that have it are written as the JSON they come from.
golden.canonical = canonicalCases.map((input) => {
  const text = JSON.stringify(input);
  return { i: text ?? "null", o: canonicalJson(JSON.parse(text ?? "null")) };
});

// ---- manifests --------------------------------------------------------------------------------------
const msg = (role, text, time, extra = {}) => ({ role, text, time, ...extra });
const baseBot = { id: "bot-1", name: "Pip", role: "Helper", instructions: "Be kind.", summary: "S", skillsOff: ["a"], mcpOff: [] };
const base = (extra = {}) => ({ version: 1, bot: baseBot, chats: [], runs: [], panels: [], frames: {}, skills: [], pluginEnablement: [], projectRefs: [], profileFiles: {}, memory: "", ...extra });
const chatA = { id: "chat-a", title: "Main", main: true, messages: [msg("user", "Hi", 1), msg("assistant", "Hello", 2, { runId: "run-1" })], schedules: [{ id: "s1", name: "Morning", prompt: "Go", cron: "0 9 * * *", timezone: "UTC", recurring: true, routine: true, enabled: true }] };
const chatB = { id: "chat-b", title: "Zeta", main: false, messages: [msg("user", "Z", 3)], schedules: [] };
const chatC = { id: "chat-c", title: "alpha", main: false, messages: [], schedules: [], savedForks: { f2: { messages: [msg("assistant", "x", 5, { alert: { runId: "run-2", offer: "o", chosen: null } }), msg("user", "y", 6)] }, f1: { messages: [msg("assistant", "q", 7, { proactiveRunId: "run-1" })] }, bad: { messages: 3 } } };
const runs = [{ id: "run-1", chatId: "chat-a", status: "done", time: 10 }, { id: "run-2", chatId: "chat-b", status: "failed", proactive: true, silent: false, createdAt: 11 }, { id: "run-3", chatId: "missing" }];
const provenance = (source, bots) => JSON.stringify({ id: "e1", text: "t", ...(source && { source }), ...(bots && { bots }) });
const continuity = {
  files: {
    "daily/2026-01-01.md": "one\r\ntwo",
    "bank.jsonl": [provenance({ type: "chat", chatId: "chat-a", runId: "run-1", botId: "bot-1" }, ["bot-1", "bot-2"]), "not json", "", `{"x":1}`, provenance({ type: "chat", chatId: "gone" }, null), provenance({ type: "run", chatId: "chat-b", runId: "run-9" }, null)].join("\r\n"),
    ".premigration/old.jsonl": "keep\r\nas is",
    "skip.bin": 5,
  },
  owner: {
    bank: [{ id: "b2", text: "two", bots: ["bot-1"] }, { id: "b1", text: "one", source: { type: "chat", chatId: "chat-b", unmoved: true } }, { id: "b0", source: { type: "tool", chatId: "chat-a", runId: "run-2" } }, { nope: 1 }, null],
    people: { index: [{ slug: "zed", name: "Z", bots: ["bot-1"] }, { id: "amy", name: "A" }, { name: "no key" }], pages: { "amy.md": "A\r\nB", "log.jsonl": [provenance(null, ["bot-1"]), provenance({ type: "chat", chatId: "chat-a" }, null)].join("\n"), "n.json": 7 } },
    groups: { index: [], pages: {} },
  },
};
const goals = [
  { item: { id: "g1", title: "Sub", body: "b", status: "open", category: "c", notToday: true, parentGoalId: "g0", linkedRoutineIds: ["r2", "r10", "r1"], progressCount: "3", lastProgressAt: 99 }, textFiles: { "GOAL.md": "goal\r\ntext", "notes/a.md": "n", "../evil": "x", "files/a.bin": "no", "study.json": 5 }, attachments: [{ relPath: "files/z.bin", sha256: sha("z"), bytes: 1 }, { relPath: "files/a.bin", sha256: sha("a"), bytes: 2 }], letterReadState: { b: 2, a: 1 } },
  { item: { id: "g0", title: "Top", body: "", linkedRoutineIds: "x" }, textFiles: {}, attachments: [], letterReadState: {} },
  { item: { id: "g2", title: "Top", body: "z" } },
];
const frames = {
  f1: { id: "11111111-1111-4111-8111-111111111111", html: "<p>x</p>", sqlite: true, liveVersion: "v2", blobs: [{ relPath: "versions/v1/index.html", sha256: sha("i"), bytes: 1 }, { relPath: "db.sqlite", sha256: sha("d"), bytes: 4 }] },
  f2: { id: "22222222-2222-4222-8222-222222222222", html: 5, blobs: [] },
  f3: { id: "33333333-3333-4333-8333-333333333333", liveVersion: "v1" },
  f4: null,
};
const traces = [JSON.stringify({ at: 1, bots: ["bot-1", "other"], runId: "run-1", delivery: { chatId: "chat-a", channel: "x" } }), JSON.stringify({ at: 2, bots: "no", runId: "zzz", delivery: { chatId: "elsewhere" } }), JSON.stringify({ at: 3, delivery: {} }), "not json", "5", JSON.stringify([1, 2]), "null", ""].join("\r\n");
const bundles = [
  {},
  base(),
  { bot: null },
  base({ version: 2 }),
  base({ chats: [chatB, chatA, chatC], runs }),
  base({ chats: [chatA], runs, memory: "  note\r\nmore  ", feedTaste: " taste\r\n", profileFiles: { "AGENTS.md": "rules", "EMPTY.md": "", "N.md": 4 } }),
  base({ traces, chats: [chatA, chatB], runs }),
  base({ traces: "   " }),
  base({ panels: [{ key: "b", title: "B", blocks: [{ t: 1 }] }, { key: "a" }], skills: [{ name: "z", files: [{ relPath: "SKILL.md", contentBase64: "QQ==" }, { relPath: "a.md", contentBase64: "Qg==" }] }, { name: "a" }], pluginEnablement: [{ id: "p2", name: "P2", scope: "all" }, { id: "p1" }], projectRefs: [{ id: "r2", name: "R2", folder: "/x" }, { id: "r1", name: "R1" }] }),
  base({ version: 2, continuity, goals, frames, chats: [chatA, chatB, chatC], runs }),
  base({ continuity: {}, goals: [] }),
  base({ goals: [{ item: { id: "g", title: "T" } }] }),
  base({ continuity: { files: { "x.md": "y" } } }),
  base({ continuity: { owner: { people: { pages: { "a.md": "b" } } } } }),
  base({ frames: { a: { blobs: [{ relPath: "db.sqlite", sha256: "s", bytes: 3 }] } }, version: 2 }),
  base({ version: "2", bot: { id: "", name: 5 } }),
  base({ chats: [{ id: "c", title: "T", main: true, messages: [msg("user", "a", 1)], schedules: [{ name: "n", recurring: 1, routine: 0 }] }, { id: "d", title: "T", main: true, messages: [], schedules: [] }] }),
];
for (const bundle of bundles) golden.manifests.push({ i: bundle, ...record(() => computeBundleManifest(bundle)) });
for (const bundle of bundles) golden.continuity.push({ i: bundle, o: bundleHasContinuityData(bundle) });
golden.continuity.push({ i: null, o: bundleHasContinuityData(null) });

// ---- receipts ---------------------------------------------------------------------------------------
const manifestOf = (bundle) => computeBundleManifest(bundle);
// Receipts are stored as the manifests once and cases that change one field of a copy.
golden.receiptManifests = [];
const receiptBundles = [bundles[1], bundles[3], bundles[4], bundles[6], bundles[9], bundles[14]];
for (const bundle of receiptBundles) golden.receiptManifests.push(manifestOf(bundle));
golden.receipts = [];
golden.receiptManifests.forEach((m, index) => {
  const same = { x: index, o: verifyTransferReceipt(m, clone(m)) };
  golden.receipts.push(same);
  for (const key of Object.keys(m)) {
    const bumped = typeof m[key] === "number" ? m[key] + 1 : typeof m[key] === "string" ? m[key] + "x" : m[key] === true ? false : true;
    for (const [kind, value] of [["set", bumped], ["del", null], ["set", null]]) {
      const actual = clone(m);
      if (kind === "del") delete actual[key];
      else actual[key] = value;
      const entry = { x: index, k: key, ...(kind === "del" ? { del: true } : { v: value }), o: verifyTransferReceipt(m, actual) };
      // Only the cases that tell something new are kept: a refusal, or a change that passes anyway.
      golden.receipts.push(entry);
    }
  }
});
golden.receiptPairs = [];
for (const [expected, actual] of [[null, {}], [{}, null], [{}, {}], [{ chatCount: 1 }, { chatCount: "1" }], [{ requiresExtendedReceipt: true }, {}], [{ traceCount: 2 }, { traceCount: 2 }], [{ goalCount: 1 }, {}], [{ goalCount: 0 }, {}], [{ extendedSha256: "a", traceCount: 1 }, { extendedSha256: "a", traceCount: 1 }], [{ extendedSha256: "a", traceCount: 1 }, { extendedSha256: "a", traceCount: 2 }], [{ goalCount: 1, extendedSha256: "a" }, { goalCount: 2, extendedSha256: "a" }]]) {
  golden.receiptPairs.push({ x: expected, a: actual, o: verifyTransferReceipt(expected, actual) });
}

// ---- base64 as Buffer.from reads it -----------------------------------------------------------------
for (const text of ["", "QQ==", "QQ", "QUI=", "QUJD", "QUJDRA==", "QUJDRA", "a-_b", "a+/b", "QU JD\nRA==", "QQ==QUJD", "=", "A", "AA", "AAA", "AAAA", "AAAAA", "!!!!", "é", "Zm9v\r\nYmFy", "____", "----"]) {
  golden.base64.push({ i: text, o: Buffer.from(text, "base64").toString("hex") });
}

// ---- zip ----------------------------------------------------------------------------------------------
const zipCases = [
  [{ path: "a.txt", data: "hello hello hello hello hello hello hello hello" }],
  [{ path: "small", data: "x" }, { path: "dir/é.md", data: "# é\n".repeat(50) }, { path: "/lead\\slash/b.txt", data: Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) }],
  [],
  [{ path: "a", data: "1" }, { path: "a", data: "2" }],
  [{ path: "../x", data: "1" }],
  [{ path: "a/../x", data: "1" }],
  [{ path: "", data: "1" }],
  [{ path: "//", data: "1" }],
];
const time = new Date(2026, 0, 15, 12, 30, 46);
const readZip = (bytes) => {
  const end = bytes.length - 22;
  const count = bytes.readUInt16LE(end + 10);
  let at = bytes.readUInt32LE(end + 16);
  const entries = [];
  for (let n = 0; n < count; n++) {
    const method = bytes.readUInt16LE(at + 10);
    const crc = bytes.readUInt32LE(at + 16);
    const stored = bytes.readUInt32LE(at + 20);
    const size = bytes.readUInt32LE(at + 24);
    const nameLength = bytes.readUInt16LE(at + 28);
    const flags = bytes.readUInt16LE(at + 8);
    const dosTime = bytes.readUInt16LE(at + 12);
    const dosDate = bytes.readUInt16LE(at + 14);
    const attributes = bytes.readUInt32LE(at + 38);
    const offset = bytes.readUInt32LE(at + 42);
    const name = bytes.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    const dataAt = offset + 30 + bytes.readUInt16LE(offset + 26) + bytes.readUInt16LE(offset + 28);
    const raw = bytes.subarray(dataAt, dataAt + stored);
    const content = method === 8 ? inflateRawSync(raw) : raw;
    entries.push({ name, method, crc, size, flags, dosTime, dosDate, attributes, contentSha256: sha(content) });
    at += 46 + nameLength;
  }
  return { count, entries };
};
for (const files of zipCases) {
  const result = record(() => zip(files.map((file) => ({ ...file, time }))));
  const wire = files.map((file) => ({ path: file.path, data: Buffer.isBuffer(file.data) ? file.data.toString("hex") : Buffer.from(file.data).toString("hex") }));
  if (result.o !== undefined) {
    golden.zips.push({ i: wire, o: readZip(zip(files.map((file) => ({ ...file, time })))) });
  } else {
    golden.zips.push({ i: wire, ...result });
  }
}

// ---- real workspaces --------------------------------------------------------------------------------
const makeWorkspace = () => {
  const dir = temp();
  const ws = new Workspace(dir, fakeClient().client, () => {});
  return { dir, ws };
};
const closeAll = (...list) => {
  for (const ws of list) {
    ws.nodeHost.close();
    ws.hostDispatch.close();
  }
};
function seedBot(ws, { name, role = "Helper", memory = "", agentsMd = "", routine = null, panel = null, skill = null }) {
  const botId = ws.addBot({ name, role, instructions: `You are ${name}.` });
  const mainChat = ws.state.chats.find((c) => c.botId === botId);
  mainChat.messages.push({ role: "user", text: `Hello ${name}`, time: 1700000001000 }, { role: "assistant", text: `Hi from ${name}!`, time: 1700000002000 });
  if (memory) ws.memory.write(botId, memory);
  if (agentsMd) writeProfile(ws, botId, { file: "AGENTS.md", previous: "", text: agentsMd });
  if (routine) {
    mainChat.schedules ??= [];
    mainChat.schedules.push({ id: "sched-" + botId, name: routine.name || "Morning Check", prompt: routine.prompt || "Run check", cron: routine.cron || "0 9 * * 1-5", timezone: routine.timezone || "America/Chicago", recurring: true, routine: true, enabled: routine.enabled !== false, nextAt: Date.now() + 3600_000 });
  }
  if (panel) ws.state.panels.push({ id: "panel-" + botId, spaceId: "today", botId, key: panel.key || "daily-brief", title: panel.title || "Daily Brief", blocks: [{ type: "markdown", text: panel.text || "All clear." }], revision: 1, updatedAt: Date.now() });
  if (skill) {
    const skillDir = join(ws.dir, "skills", skill.name);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), skill.content || `# ${skill.name}\n`);
  }
  ws.save();
  return botId;
}

// ---- plans ------------------------------------------------------------------------------------------
{
  const { dir, ws } = makeWorkspace();
  const projDir = join(dir, "repo");
  mkdirSync(projDir, { recursive: true });
  const mover = seedBot(ws, { name: "Mover", memory: "- Remembers deploy scripts", agentsMd: "# rules", routine: { name: "Standup", cron: "30 8 * * 1-5", timezone: "America/New_York" }, panel: { key: "status", title: "Status" }, skill: { name: "deploy-helper" } });
  const keeper = seedBot(ws, { name: "Keeper", memory: "- Local helper" });
  const trash = seedBot(ws, { name: "TrashBot" });
  ws.vault.entries["secret-1"] = { label: "Deploy Token", kind: "api-key", owner: "owner", secret: "SUPER-SECRET-VALUE" };
  mkdirSync(join(ws.dir, "wiki"), { recursive: true });
  writeFileSync(join(ws.dir, "wiki", "index.md"), "# Team Wiki\n");
  const pid = ws.projects.create({ name: "App Repo", folder: projDir });
  const inventory = inspectLocalWorkspace(ws);
  const others = ws.state.bots.filter((b) => ![mover, keeper, trash].includes(b.id)).map((b) => b.id);
  const hosts = [
    { serverId: "host-target", name: "Studio Mac", role: "standard", online: true, unavailable: false, botCount: 2, migrationReceiptVersion: 2, capabilities: ["continuity-v1"] },
    { serverId: "host-old", name: "Old Mac", online: true, unavailable: false, migrationReceiptVersion: 1, capabilities: [] },
    { serverId: "host-offline", name: "Sleepy Laptop", role: "standard", online: false, unavailable: true, botCount: 1 },
    { serverId: "host-paused", name: "Paused", online: false, unavailable: false },
  ];
  const keepOthers = others.map((botId) => ({ botId, action: "keep" }));
  const inputs = [
    {},
    { nodeName: "  Mac\u0000Mini\u0007 " },
    { nodeName: "N", botActions: [...keepOthers, { botId: mover, action: "move", targetHostId: "host-target" }, { botId: keeper, action: "keep" }, { botId: trash, action: "delete" }], requireConfirmation: true },
    { nodeName: "N", botActions: [...keepOthers, { botId: mover, action: "move", targetHostId: "host-target" }, { botId: keeper, action: "keep" }, { botId: trash, action: "delete" }], requireConfirmation: true, confirmDelete: " DELETE " },
    { nodeName: "N", botActions: [...keepOthers, { botId: mover, action: "move", targetHostId: "host-target" }, { botId: keeper, action: "keep" }, { botId: trash, action: "delete" }], confirmDelete: "delete" },
    { nodeName: "N", sameForAll: { action: "move", targetHostId: "host-offline" } },
    { nodeName: "N", sameForAll: { action: "move", targetHostId: "host-paused" } },
    { nodeName: "N", sameForAll: { action: "move", targetHostId: "host-old" } },
    { nodeName: "N", sameForAll: { action: "move", targetHostId: "nope" } },
    { nodeName: "N", sameForAll: { action: "move" } },
    { nodeName: "N", sameForAll: { action: "fly" } },
    { nodeName: "N", sameForAll: [] },
    { nodeName: "N", sameForAll: { action: "move", targetHostId: "host-target" }, botActions: [{ botId: keeper, action: "keep" }] },
    { nodeName: "N", sameForAll: { action: "keep" }, botActions: { [mover]: "delete", [trash]: { action: "move", targetHostId: " host-target " }, [keeper]: { action: "move" }, ghost: "keep" }, requireConfirmation: true },
    { nodeName: "N", sameForAll: { action: "keep" }, botActions: [null, 5, { botId: 5, action: "keep" }, { action: "keep" }, { botId: mover, action: "delete" }] },
    { nodeName: "N", sameForAll: { action: "keep" }, sharedProjects: [pid, pid, "missing", 5] },
    { nodeName: "N", sameForAll: { action: "keep" }, sharedProjects: "all" },
    { nodeName: 5, sameForAll: { action: "keep" } },
  ];
  for (const input of inputs) golden.plans.push({ i: input, ...record(() => buildConversionPlan(ws, input, hosts.map((h) => ({ ...h })))) });
  golden.plans.push({ i: {}, hosts: [], ...record(() => buildConversionPlan(ws, { sameForAll: { action: "keep" } }, [])) });
  golden.planInventory = clone(inventory);
  golden.planHosts = hosts;
  golden.planHostName = ws.nodeHost.name;
  golden.planDir = dir;
  golden.targets = [
    { i: hosts, o: clone([]) },
  ];
  // The hosts as teamwork reports them, and as the conversion lists them.
  const peers = {
    available: () => true,
    hosts: async () => [{ serverId: "t1", name: "T1", pin: "p" }, { serverId: "t2", name: "T2", pin: "p" }, { serverId: "t3", name: "T3", pin: "p" }, { serverId: "t4", name: "T4", pin: "p" }],
    call: async (id) => {
      if (id === "t1") return { name: "Named", role: "node", online: true, paused: true, version: 3, migrationReceiptVersion: 2, capabilities: ["continuity-v1", "x"], bots: [{ id: "a" }], operations: [], projects: [] };
      if (id === "t2") return { online: false, capabilities: "no", migrationReceiptVersion: 1.5 };
      if (id === "t3") throw Object.assign(new Error("off"), { code: "TEAMWORK_OFFLINE" });
      throw new Error("boom");
    },
  };
  const raw = (await peerCapabilities(peers)).hosts;
  golden.targets = [{ i: clone(raw), o: clone(await listConversionTargets(null, peers)) }];
  golden.targetsSupport = (await listConversionTargets(null, peers)).map((host) => targetSupportsContinuity(host));
  closeAll(ws);
}

// ---- the receiver on a real destination ------------------------------------------------------------
const peer = { serverId: "peer-1", name: "Peer", verify: async () => {} };
const otherPeer = { serverId: "peer-2", name: "Other", verify: async () => {} };
// A buffer of one repeated byte is stored as a marker the Rust test expands again, to keep the file small.
const chunkOf = (buf) => ({ data: buf.length > 1000 && buf.every((b) => b === buf[0]) ? `@fill:${buf[0]}:${buf.length}` : buf.toString("base64"), sha256: sha(buf) });
const CHUNK = 48 * 1024;
const cut = (buf) => {
  const out = [];
  for (let at = 0; at < buf.length; at += CHUNK) out.push(buf.subarray(at, at + CHUNK));
  return out;
};
const bundleBytes = (bundle) => Buffer.from(JSON.stringify(bundle), "utf8");
const goalBlob = Buffer.alloc(CHUNK + 123, 7);
const smallBlob = Buffer.from("small attachment");
const sqliteBytes = (() => {
  const file = join(temp(), "frame.db");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE t (a TEXT); INSERT INTO t VALUES ('x');");
  db.close();
  return readFileSync(file);
})();
const brokenSqlite = Buffer.concat([sqliteBytes.subarray(0, 100), Buffer.alloc(sqliteBytes.length - 100, 0xff)]);
const FRAME = "11111111-1111-4111-8111-111111111111";
const goodBundle = base({
  version: 2,
  goals: [{ item: { id: "goal-1", title: "G" }, textFiles: {}, attachments: [{ relPath: "files/a.bin", sha256: sha(goalBlob), bytes: goalBlob.length }, { relPath: "files/b.txt", sha256: sha(smallBlob), bytes: smallBlob.length }] }],
  frames: { f: { id: FRAME, blobs: [{ relPath: "db.sqlite", sha256: sha(sqliteBytes), bytes: sqliteBytes.length }] } },
  continuity: { files: {}, owner: { bank: [], people: { index: [], pages: {} }, groups: { index: [], pages: {} } } },
});
const goodManifest = computeBundleManifest(goodBundle);
const begin = (extra = {}) => ({ transferId: "t-1", jobId: "j-1", botId: "bot-1", manifest: goodManifest, payloadSha256: sha(bundleBytes(goodBundle)), totalChunks: cut(bundleBytes(goodBundle)).length, totalBytes: bundleBytes(goodBundle).length, ...extra });
const goalStart = (rel, blob, extra = {}) => ({ transferId: "t-1", goalId: "goal-1", relPath: rel, totalBytes: blob.length, totalChunks: blob.length === 0 ? 0 : Math.ceil(blob.length / CHUNK), sha256: sha(blob), ...extra });
const frameStart = (rel, blob, extra = {}) => ({ transferId: "t-1", kind: "frame", frameId: FRAME, relPath: rel, totalBytes: blob.length, totalChunks: blob.length === 0 ? 0 : Math.ceil(blob.length / CHUNK), sha256: sha(blob), ...extra });
const blobChunks = (start, blob, frame = false) => cut(blob).map((buf, index) => ["migrate.blob.chunk", { transferId: "t-1", ...(frame ? { kind: "frame", frameId: FRAME } : { goalId: "goal-1" }), relPath: start.relPath, index, ...chunkOf(buf) }]);
const bundleChunks = (bundle) => cut(bundleBytes(bundle)).map((buf, index) => ["migrate.chunk", { transferId: "t-1", index, ...chunkOf(buf) }]);
const huge = (bytes) => ({ length: bytes });
const sequences = [
  ["refusals before any session", [
    ["migrate.begin", {}], ["migrate.begin", { transferId: "   " }], ["migrate.begin", { transferId: 5 }], ["migrate.nope", { transferId: "t-1" }], ["migrate.chunk", { transferId: "t-1" }],
    ["migrate.blob.start", { transferId: "t-1" }], ["migrate.blob.chunk", { transferId: "t-1" }], ["migrate.blob.commit", { transferId: "t-1" }], ["migrate.commit", { transferId: "t-1" }], ["migrate.verify", { transferId: "t-1" }],
    ["migrate.activate", { transferId: "t-1" }], ["migrate.rollback", { transferId: "t-1" }], ["migrate.begin", { transferId: "\u0000\u0001 t-1 \u007f" }],
  ]],
  ["begin limits", [
    ["migrate.begin", begin({ totalChunks: 0 })], ["migrate.begin", begin({ totalChunks: 601 })], ["migrate.begin", begin({ totalChunks: 600, totalBytes: 0 })], ["migrate.begin", begin({ totalChunks: 1.5 })], ["migrate.begin", begin({ totalChunks: "2", totalBytes: "5" })],
    ["migrate.begin", begin({ totalChunks: 600, totalBytes: 24 * 1024 * 1024 })], ["migrate.begin", begin({ totalChunks: 1, totalBytes: 24 * 1024 * 1024 + 1 })], ["migrate.begin", begin({ totalChunks: 1, totalBytes: 1 })], ["migrate.begin", begin({ totalChunks: null })],
    ["migrate.begin", begin({ totalChunks: 1, totalBytes: NaN })], ["migrate.begin", begin({ totalChunks: 1, totalBytes: undefined })],
  ]],
  ["a whole transfer with resume, other peers and goal and panel files", [
    ["migrate.begin", begin()], ["migrate.begin", begin()], ["migrate.chunk", { transferId: "t-1", index: 0, data: "AAAA", sha256: "bad" }],
    ...bundleChunks(goodBundle).slice(0, 1),
    ["migrate.begin", begin()], ["migrate.begin", begin({ payloadSha256: "different" })], ["migrate.begin", begin({ payloadSha256: undefined })], ["migrate.begin", begin({ jobId: "j-2" })],
    ["migrate.begin", { ...begin(), manifest: null }], ["migrate.begin", begin()],
    ["migrate.chunk", { transferId: "t-1", index: -1, ...chunkOf(Buffer.from("a")) }], ["migrate.chunk", { transferId: "t-1", index: 99, ...chunkOf(Buffer.from("a")) }], ["migrate.chunk", { transferId: "t-1", index: 0, data: 5, sha256: "x" }],
    ["migrate.chunk", { transferId: "t-1", index: "0", ...chunkOf(Buffer.from("a")) }], ["migrate.chunk", { transferId: "t-1", index: 0.5, ...chunkOf(Buffer.from("a")) }],
    ...bundleChunks(goodBundle),
    ["migrate.begin", begin()],
    ["migrate.commit", { transferId: "t-1" }],
    ["migrate.blob.start", goalStart("files/a.bin", goalBlob)], ["migrate.blob.start", goalStart("files/a.bin", goalBlob)],
    ["migrate.blob.commit", { transferId: "t-1", goalId: "goal-1", relPath: "files/a.bin" }],
    ["migrate.blob.chunk", { transferId: "t-1", goalId: "goal-1", relPath: "files/a.bin", index: 3, ...chunkOf(Buffer.from("a")) }],
    ["migrate.blob.chunk", { transferId: "t-1", goalId: "goal-1", relPath: "files/a.bin", index: 0, ...chunkOf(Buffer.from("short")) }],
    ["migrate.blob.chunk", { transferId: "t-1", goalId: "goal-1", relPath: "files/a.bin", index: 1, ...chunkOf(Buffer.alloc(CHUNK, 7)) }],
    ["migrate.blob.chunk", { transferId: "t-1", goalId: "goal-1", relPath: "files/a.bin", index: 0, ...chunkOf(Buffer.alloc(CHUNK + 1, 7)) }],
    ["migrate.blob.chunk", { transferId: "t-1", goalId: "goal-1", relPath: "files/a.bin", index: 0, data: chunkOf(Buffer.alloc(CHUNK, 7)).data, sha256: "no" }],
    ...blobChunks(goalStart("files/a.bin", goalBlob), goalBlob).slice(0, 1),
    ["migrate.blob.commit", { transferId: "t-1", goalId: "goal-1", relPath: "files/a.bin" }],
    ...blobChunks(goalStart("files/a.bin", goalBlob), goalBlob).slice(1),
    ["migrate.blob.commit", { transferId: "t-1", goalId: "goal-1", relPath: "files/a.bin", sha256: sha("other") }],
    ["migrate.blob.start", goalStart("files/a.bin", goalBlob)],
    ...blobChunks(goalStart("files/a.bin", goalBlob), goalBlob),
    ["migrate.blob.commit", { transferId: "t-1", goalId: "goal-1", relPath: "files/a.bin", sha256: sha(goalBlob) }],
    ["migrate.blob.commit", { transferId: "t-1", goalId: "goal-1", relPath: "files/a.bin" }],
    ["migrate.blob.start", goalStart("files/a.bin", goalBlob)], ["migrate.blob.chunk", { transferId: "t-1", goalId: "goal-1", relPath: "files/a.bin", index: 0, ...chunkOf(Buffer.alloc(CHUNK, 7)) }],
    ["migrate.commit", { transferId: "t-1" }],
    ["migrate.blob.start", goalStart("files/b.txt", smallBlob)], ...blobChunks(goalStart("files/b.txt", smallBlob), smallBlob), ["migrate.blob.commit", { transferId: "t-1", goalId: "goal-1", relPath: "files/b.txt" }],
    ["migrate.commit", { transferId: "t-1" }],
    ["migrate.blob.start", frameStart("db.sqlite", brokenSqlite)], ...blobChunks(frameStart("db.sqlite", brokenSqlite), brokenSqlite, true), ["migrate.blob.commit", { transferId: "t-1", kind: "frame", frameId: FRAME, relPath: "db.sqlite" }],
    ["migrate.blob.start", frameStart("db.sqlite", Buffer.alloc(0))], ["migrate.blob.commit", { transferId: "t-1", kind: "frame", frameId: FRAME, relPath: "db.sqlite" }],
    ["migrate.blob.start", frameStart("db.sqlite", sqliteBytes)], ...blobChunks(frameStart("db.sqlite", sqliteBytes), sqliteBytes, true), ["migrate.blob.commit", { transferId: "t-1", kind: "frame", frameId: FRAME, relPath: "db.sqlite" }],
    ["migrate.begin", begin()],
    ["migrate.commit", { transferId: "t-1" }],
  ]],
  ["blob starts", [
    ["migrate.begin", begin()],
    ["migrate.blob.start", goalStart("files/a.bin", goalBlob, { sha256: "XYZ" })], ["migrate.blob.start", goalStart("files/a.bin", goalBlob, { sha256: sha("a").toUpperCase() })], ["migrate.blob.start", goalStart("files/a.bin", goalBlob, { totalChunks: 2 })],
    ["migrate.blob.start", goalStart("files/a.bin", goalBlob, { totalChunks: "3" })], ["migrate.blob.start", goalStart("files/a.bin", goalBlob, { totalBytes: 0, totalChunks: 0 })], ["migrate.blob.start", goalStart("files/a.bin", goalBlob, { totalBytes: -1, totalChunks: 0 })],
    ["migrate.blob.start", goalStart("files/a.bin", goalBlob, { goalId: "" })], ["migrate.blob.start", goalStart("files/a.bin", goalBlob, { goalId: "bad/id" })], ["migrate.blob.start", goalStart("files/a.bin", goalBlob, { goalId: "a b" })], ["migrate.blob.start", goalStart("files/a.bin", goalBlob, { goalId: "x".repeat(81) })],
    ...["files/", "files", "/files/a", "files/../a", "files//a", "files/a.tmp", "notes/a", "files/a\\b", "files/a\u0000b", `files/${"x".repeat(300)}`, "files/./a", "", "files/ok.bin"].map((rel) => ["migrate.blob.start", goalStart(rel, smallBlob)]),
    ["migrate.blob.start", { ...goalStart("files/big.bin", smallBlob), totalBytes: 50 * 1024 * 1024 + 1, totalChunks: Math.ceil((50 * 1024 * 1024 + 1) / CHUNK) }],
    ["migrate.blob.start", { ...goalStart("files/big1.bin", smallBlob), goalId: "goal-9", totalBytes: 30 * 1024 * 1024, totalChunks: 30 * 1024 * 1024 / CHUNK }],
    ["migrate.blob.start", { ...goalStart("files/big2.bin", smallBlob), goalId: "goal-9", totalBytes: 20 * 1024 * 1024 + 1, totalChunks: Math.ceil((20 * 1024 * 1024 + 1) / CHUNK) }],
    ["migrate.blob.start", { ...goalStart("files/big2.bin", smallBlob), goalId: "goal-9", totalBytes: 20 * 1024 * 1024, totalChunks: 20 * 1024 * 1024 / CHUNK }],
    ["migrate.blob.start", { ...goalStart("files/big1.bin", smallBlob), goalId: "goal-9", totalBytes: 20 * 1024 * 1024, totalChunks: 20 * 1024 * 1024 / CHUNK }],
    ["migrate.blob.start", { ...goalStart("files/big3.bin", smallBlob), goalId: "goal-9", totalBytes: 10 * 1024 * 1024 + 1, totalChunks: Math.ceil((10 * 1024 * 1024 + 1) / CHUNK) }],
    ...["db.sqlite", "versions/v1/db.sqlite", "versions/v1/index.html", "versions/v10/data.json", "versions/v0/index.html", "versions/v01/index.html", "versions/v1/other.txt", "versions/v1/index.html/", "../db.sqlite", "", "db.sqlite\n", "versions/v1/version.json"].map((rel) => ["migrate.blob.start", frameStart(rel, smallBlob)]),
    ...["", "not-a-uuid", FRAME.toUpperCase(), `${FRAME}0`, "11111111-1111-4111-8111-11111111111g"].map((frameId) => ["migrate.blob.start", frameStart("db.sqlite", smallBlob, { frameId })]),
    ["migrate.blob.start", frameStart("db.sqlite", smallBlob, { kind: undefined })], ["migrate.blob.start", { ...goalStart("files/x.bin", smallBlob), frameId: FRAME, relPath: "versions/v1/index.html" }],
    ["migrate.blob.start", { ...frameStart("db.sqlite", smallBlob), totalBytes: 16 * 1024 * 1024 + 1, totalChunks: Math.ceil((16 * 1024 * 1024 + 1) / CHUNK) }],
    ["migrate.blob.start", { ...frameStart("db.sqlite", smallBlob), totalBytes: 16 * 1024 * 1024, totalChunks: 16 * 1024 * 1024 / CHUNK + 0 === Math.floor(16 * 1024 * 1024 / CHUNK) ? 16 * 1024 * 1024 / CHUNK : Math.ceil(16 * 1024 * 1024 / CHUNK) }],
    ["migrate.blob.start", { ...frameStart("versions/v1/index.html", smallBlob), totalBytes: 512 * 1024 + 1, totalChunks: Math.ceil((512 * 1024 + 1) / CHUNK) }],
    ["migrate.blob.start", { ...frameStart("versions/v1/index.html", smallBlob), totalBytes: 512 * 1024, totalChunks: Math.ceil((512 * 1024) / CHUNK) }],
    ...Array.from({ length: 18 }, (_, n) => ["migrate.blob.start", { ...frameStart(`versions/v${n + 1}/db.sqlite`, smallBlob), totalBytes: 16 * 1024 * 1024, totalChunks: Math.ceil(16 * 1024 * 1024 / CHUNK) }]),
    ["migrate.blob.chunk", { transferId: "t-1", kind: "frame", frameId: FRAME, relPath: "nothing", index: 0, data: "", sha256: sha("") }],
    ["migrate.blob.commit", { transferId: "t-1", kind: "frame", frameId: FRAME, relPath: "nothing" }],
    ["migrate.begin", begin({ totalChunks: 7 })], ["migrate.blob.start", goalStart("files/ok.bin", smallBlob)],
  ]],
  ["a peer that is not the sender of a session", [
    ["migrate.begin", begin()], ["migrate.begin", begin(), "other"], ["migrate.chunk", { transferId: "t-1", index: 0, ...chunkOf(Buffer.from("a")) }, "other"], ["migrate.blob.start", goalStart("files/a.bin", smallBlob), "other"],
    ["migrate.blob.chunk", { transferId: "t-1" }, "other"], ["migrate.blob.commit", { transferId: "t-1" }, "other"], ["migrate.commit", { transferId: "t-1" }, "other"], ["migrate.begin", begin(), "other"],
  ]],
  ["commit refusals", (() => {
    const wrong = base({ bot: { ...baseBot, name: "Other" } });
    const wrongBytes = bundleBytes(wrong);
    const goalMissing = base({ goals: [{ item: { id: "goal-1" }, attachments: [{ relPath: "files/a.bin", sha256: sha(smallBlob), bytes: smallBlob.length }] }] });
    const goalBad = base({ goals: [{ item: { id: "goal-1" }, attachments: [{ relPath: "../a", sha256: sha(smallBlob), bytes: 1 }] }] });
    const goalBigger = base({ goals: [{ item: { id: "goal-1" }, attachments: [{ relPath: "files/a", sha256: "x", bytes: 30 * 1024 * 1024 }, { relPath: "files/b", sha256: "x", bytes: 30 * 1024 * 1024 }] }] });
    const goalId = base({ goals: [{ item: { id: "bad id" }, attachments: [{ relPath: "files/a", sha256: "x", bytes: 1 }] }] });
    const frameBad = base({ frames: { f: { id: "nope", blobs: [{ relPath: "db.sqlite", sha256: "x", bytes: 1 }] } } });
    const frameBig = base({ frames: { f: { id: FRAME, blobs: [{ relPath: "db.sqlite", sha256: "x", bytes: 16 * 1024 * 1024 + 1 }] } } });
    const frameTotal = base({ frames: { f: { id: FRAME, blobs: Array.from({ length: 17 }, (_, n) => ({ relPath: `versions/v${n + 1}/db.sqlite`, sha256: "x", bytes: 16 * 1024 * 1024 })) } } });
    const frameMissing = base({ frames: { f: { id: FRAME, blobs: [{ relPath: "db.sqlite", sha256: "x", bytes: 1 }] } } });
    const frameMismatch = base({ frames: { f: { id: FRAME, blobs: [{ relPath: "versions/v1/index.html", sha256: sha(smallBlob), bytes: smallBlob.length + 1 }] } } });
    const framesSeq = (bundle, withBlob) => [
      ["migrate.begin", begin({ manifest: computeBundleManifest(bundle), payloadSha256: sha(bundleBytes(bundle)), totalChunks: cut(bundleBytes(bundle)).length, totalBytes: bundleBytes(bundle).length })],
      ...bundleChunks(bundle),
      ...(withBlob ? [["migrate.blob.start", frameStart("versions/v1/index.html", smallBlob)], ...blobChunks(frameStart("versions/v1/index.html", smallBlob), smallBlob, true), ["migrate.blob.commit", { transferId: "t-1", kind: "frame", frameId: FRAME, relPath: "versions/v1/index.html" }]] : []),
      ["migrate.commit", { transferId: "t-1" }],
    ];
    const beginFor = (bundle, extra = {}) => ["migrate.begin", begin({ manifest: computeBundleManifest(bundle), payloadSha256: sha(bundleBytes(bundle)), totalChunks: cut(bundleBytes(bundle)).length, totalBytes: bundleBytes(bundle).length, ...extra })];
    return [
      beginFor(goodBundle), ["migrate.commit", { transferId: "t-1" }], ...bundleChunks(goodBundle).slice(0, 1), ["migrate.commit", { transferId: "t-1" }],
      ["migrate.begin", begin({ totalChunks: 1, totalBytes: 5, manifest: { contentSha256: "a" } })], ["migrate.chunk", { transferId: "t-1", index: 0, ...chunkOf(Buffer.from("not json")) }], ["migrate.commit", { transferId: "t-1" }],
      ["migrate.begin", begin({ totalChunks: 1, totalBytes: 5, manifest: { contentSha256: "a" } })], ["migrate.chunk", { transferId: "t-1", index: 0, ...chunkOf(Buffer.from("{}")) }], ["migrate.commit", { transferId: "t-1" }],
      ["migrate.begin", begin({ totalChunks: 1, totalBytes: 5, manifest: { extendedSha256: "a" } })], ["migrate.chunk", { transferId: "t-1", index: 0, ...chunkOf(Buffer.from("{}")) }], ["migrate.commit", { transferId: "t-1" }],
      ["migrate.begin", begin({ totalChunks: 1, totalBytes: 5, manifest: null })], ["migrate.chunk", { transferId: "t-1", index: 0, ...chunkOf(Buffer.from("[1]")) }],
      beginFor(wrong, { manifest: computeBundleManifest(goodBundle) }), ...bundleChunks(wrong), ["migrate.commit", { transferId: "t-1" }],
      ...[goalMissing, goalBad, goalBigger, goalId].flatMap((bundle) => [beginFor(bundle), ...bundleChunks(bundle), ["migrate.commit", { transferId: "t-1" }]]),
      ...[frameBad, frameBig, frameTotal, frameMissing].flatMap((bundle) => [beginFor(bundle), ...bundleChunks(bundle), ["migrate.commit", { transferId: "t-1" }]]),
      ...framesSeq(frameMismatch, true),
      ["migrate.rollback", { transferId: "t-1" }], ["migrate.rollback", { transferId: "t-1" }], ["migrate.commit", { transferId: "t-1" }],
      ["migrate.verify", { transferId: "t-1" }],
    ];
  })()],
];
for (const [name, steps] of sequences) {
  const { dir, ws } = makeWorkspace();
  const out = [];
  for (const [op, payload, who] of steps) {
    const sent = clone(payload) ?? null;
    const real = payload && typeof payload.data === "string" && payload.data.startsWith("@fill:") ? { ...payload, data: Buffer.alloc(Number(payload.data.split(":")[2]), Number(payload.data.split(":")[1])).toString("base64") } : payload;
    const result = await recordAsync(() => receiveMigration(ws, who === "other" ? otherPeer : peer, op, real));
    out.push({ op, p: sent, who: who ?? "peer", ...result });
  }
  golden.receiver.push({ name, steps: out });
  closeAll(ws);
}

// ---- whole conversions between two real workspaces -------------------------------------------------
const hostSource = { profileId: "owner-profile", serverId: "host-source", serverKey: "source-key", targetId: "host-target", targetKey: "target-key", name: "Source Mac", targetName: "Target Mac", verify: async () => {} };
function makePeers(targetWs, log, { hide = false, before = null } = {}) {
  return {
    available: () => true,
    hosts: async () => (hide ? [] : [{ serverId: "host-target", name: "Target Mac", pin: "pin-target" }]),
    call: async (hostId, op, payload, pin) => {
      const entry = { host: hostId, op, p: clone(payload), pin };
      try {
        if (before) await before(op, payload, entry);
        let result;
        if (op === "capabilities") result = targetWs.nodeHost.capabilities();
        else result = await targetWs.nodeHost.receive(hostSource, op, payload);
        if (entry.alter) result = entry.alter(result);
        entry.o = clone(result);
        if (op !== "capabilities") log.push(entry);
        return result;
      } catch (error) {
        entry.e = { message: String(error?.message ?? error), ...(error?.code ? { code: error.code } : {}) };
        if (op !== "capabilities") log.push(entry);
        throw error;
      }
    },
  };
}
const offline = () => Object.assign(new Error("Target offline"), { code: "TEAMWORK_OFFLINE" });
const jobOf = (result) => ({ job: clone(result.job), nodeHost: clone(result.nodeHost) });

async function scenario(name, build) {
  const source = makeWorkspace();
  const target = makeWorkspace();
  const ctx = { source: source.ws, target: target.ws, log: [], runs: [], extra: {} };
  const ids = build.seed(ctx);
  ctx.ids = ids;
  const inventory = clone(inspectLocalWorkspace(source.ws));
  const hostsRaw = clone((await peerCapabilities(makePeers(target.ws, []))).hosts);
  const sourceInfo = {
    dir: source.dir,
    nodeName: source.ws.nodeHost.name,
    inventory,
    hosts: hostsRaw,
  };
  await build.run(ctx);
  golden.runs.push({ name, ids, source: sourceInfo, runs: ctx.runs, calls: ctx.log, extra: ctx.extra, targetBots: target.ws.state.bots.map((b) => ({ id: b.id, name: b.name })), sourceBots: source.ws.state.bots.map((b) => ({ id: b.id, name: b.name })) });
  closeAll(source.ws, target.ws);
}
const moveInput = (ctx, mover, extra = {}) => ({ nodeName: "Source Node", botActions: [...ctx.source.state.bots.filter((b) => b.id !== mover).map((b) => ({ botId: b.id, action: "keep" })), { botId: mover, action: "move", targetHostId: "host-target" }], ...extra });
const step = async (ctx, label, input, options, hide = false) => {
  const mark = ctx.log.length;
  const result = await recordAsync(() => runConversion(ctx.source, input, options));
  ctx.runs.push({ label, input: clone(input), from: mark, remote: Boolean(options.peers), hide, ...(result.o ? jobOf(result.o) : result) });
  return result.o;
};

await scenario("a move with memory, routine, panel and skill", {
  seed(ctx) {
    const mover = seedBot(ctx.source, { name: "Mover", memory: "- Remembers deploy scripts", agentsMd: "# Mover rules", routine: { name: "Standup", cron: "30 8 * * 1-5", timezone: "America/New_York" }, panel: { key: "status", title: "Status" }, skill: { name: "deploy-helper" } });
    const keeper = seedBot(ctx.source, { name: "Keeper", memory: "- Local helper" });
    const trash = seedBot(ctx.source, { name: "TrashBot" });
    return { mover, keeper, trash };
  },
  async run(ctx) {
    const { mover, keeper, trash } = ctx.ids;
    const peers = makePeers(ctx.target, ctx.log);
    const input = { nodeName: "Mac Mini Node", botActions: [...ctx.source.state.bots.filter((b) => ![mover, keeper, trash].includes(b.id)).map((b) => ({ botId: b.id, action: "keep" })), { botId: mover, action: "move", targetHostId: "host-target" }, { botId: keeper, action: "keep" }, { botId: trash, action: "delete" }], confirmDelete: "DELETE" };
    await step(ctx, "refused without DELETE", { ...input, confirmDelete: "" }, { peers });
    await step(ctx, "run", input, { peers });
    const done = ctx.runs.at(-1).job;
    await step(ctx, "again", { jobId: done.id }, { peers });
    ctx.extra.undo = await recordAsync(async () => {
      const result = await undoConversion(ctx.source, { peers });
      return { ...result, snapshotPath: "<path>", nodeHost: undefined };
    });
    ctx.extra.undoCalls = ctx.log.slice(ctx.runs.at(-1).from).filter((c) => c.op === "migrate.rollback");
  },
});
await scenario("a checksum that does not match", {
  seed(ctx) {
    return { mover: seedBot(ctx.source, { name: "Alpha", memory: "- Critical note", agentsMd: "# Alpha instructions", routine: { name: "Hourly", cron: "0 * * * *", timezone: "UTC" } }) };
  },
  async run(ctx) {
    const peers = makePeers(ctx.target, ctx.log, { before: (op, _p, entry) => { if (op === "migrate.verify") entry.alter = (real) => ({ ...real, verification: { ...real.verification, contentSha256: "0000tampered0000" } }); } });
    await step(ctx, "run", moveInput(ctx, ctx.ids.mover), { peers });
    ctx.extra.sourceRoutineEnabled = ctx.source.state.chats.find((c) => c.botId === ctx.ids.mover).schedules[0].enabled;
    ctx.extra.sourceStillHasBot = ctx.source.state.bots.some((b) => b.id === ctx.ids.mover);
  },
});
await scenario("a target that goes offline in the middle and comes back", {
  seed(ctx) {
    const one = seedBot(ctx.source, { name: "BotOne", memory: "- One" });
    const two = seedBot(ctx.source, { name: "BotTwo", memory: "- Two", routine: { name: "Daily", cron: "0 7 * * *", timezone: "America/Chicago" } });
    return { one, two };
  },
  async run(ctx) {
    let fail = true;
    const peers = makePeers(ctx.target, ctx.log, { before: (op, p) => { if (fail && op === "migrate.chunk" && p.transferId.endsWith(ctx.ids.two)) throw offline(); } });
    const input = { nodeName: "Edge Mac", botActions: [...ctx.source.state.bots.filter((b) => ![ctx.ids.one, ctx.ids.two].includes(b.id)).map((b) => ({ botId: b.id, action: "keep" })), { botId: ctx.ids.one, action: "move", targetHostId: "host-target" }, { botId: ctx.ids.two, action: "move", targetHostId: "host-target" }] };
    await step(ctx, "first", input, { peers });
    fail = false;
    await step(ctx, "resume", { resume: true }, { peers });
    await step(ctx, "again", { jobId: ctx.runs.at(-1).job.id }, { peers });
  },
});
await scenario("a chunk that is lost and an activation that is lost", {
  seed(ctx) {
    return { mover: seedBot(ctx.source, { name: "Gamma", memory: "- G", routine: { name: "R", cron: "0 8 * * *", timezone: "UTC" } }) };
  },
  async run(ctx) {
    let chunkFail = true;
    let activateFail = true;
    let hide = false;
    const peers = {
      ...makePeers(ctx.target, ctx.log, { before: (op, p) => { if (chunkFail && op === "migrate.chunk" && p.index === 0) { chunkFail = false; throw offline(); } if (activateFail && op === "migrate.activate") { activateFail = false; throw offline(); } } }),
    };
    const hiding = { ...peers, hosts: async () => (hide ? [] : peers.hosts()) };
    await step(ctx, "chunk lost", moveInput(ctx, ctx.ids.mover), { peers: hiding });
    await step(ctx, "activation lost", { resume: true }, { peers: hiding });
    hide = true;
    await step(ctx, "absent", { resume: true }, { peers: hiding }, true);
    hide = false;
    await step(ctx, "back", { resume: true }, { peers: hiding });
  },
});
await scenario("a source that changes after it was verified", {
  seed(ctx) {
    return { mover: seedBot(ctx.source, { name: "Delta", memory: "- D" }) };
  },
  async run(ctx) {
    let changed = 0;
    const peers = makePeers(ctx.target, ctx.log, {
      before: (op, p, entry) => {
        if (op === "migrate.verify" && changed < 1) {
          changed++;
          const chat = ctx.source.state.chats.find((c) => c.botId === ctx.ids.mover);
          entry.alter = (result) => {
            chat.messages.push({ role: "user", text: "a new message", time: 1700000009000 });
            return result;
          };
        }
      },
    });
    await step(ctx, "run", moveInput(ctx, ctx.ids.mover), { peers });
  },
});
await scenario("keep and delete only, with no other computer", {
  seed(ctx) {
    return { keep: seedBot(ctx.source, { name: "K" }), drop: seedBot(ctx.source, { name: "D" }) };
  },
  async run(ctx) {
    const input = { nodeName: "Solo", botActions: ctx.source.state.bots.map((b) => ({ botId: b.id, action: b.id === ctx.ids.drop ? "delete" : "keep" })), confirmDelete: "DELETE" };
    await step(ctx, "run", input, {});
    await step(ctx, "move without peers", { nodeName: "Solo", sameForAll: { action: "move", targetHostId: "host-target" } }, {});
    await step(ctx, "no name", { nodeName: " ", sameForAll: { action: "keep" } }, {});
  },
});

// ---- write ------------------------------------------------------------------------------------------
const text = JSON.stringify(golden);
mkdirSync(join(here, "golden"), { recursive: true });
writeFileSync(join(here, "golden/convert.json"), text);
for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
console.log(`wrote ${golden.manifests.length} manifests, ${golden.receipts.length} receipts, ${golden.plans.length} plans, ${golden.receiver.reduce((n, s) => n + s.steps.length, 0)} receiver steps, ${golden.runs.length} runs, ${(text.length / 1024).toFixed(0)} KiB`);
process.exit(0);
