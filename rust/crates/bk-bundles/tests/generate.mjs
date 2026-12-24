// Runs the real JavaScript (node-convert.mjs and what it stands on) on a rich bot and writes what it did to
// tests/golden/bundles.json. Run from rust/crates/bk-bundles with: node tests/generate.mjs
//
// The source workspace is made with the real Workspace: memory, daily and bank records, people and groups,
// goals with files, panels with a SQLite file, spaces, chats with attachments, routines, workflows, skills of every kind,
// learned skills, a look and a tool policy. The golden file holds that workspace (its state and its files), the bundle the
// real exportBotBundle made of it, and every call and answer of a real conversion into a second real workspace. The Rust
// tests rebuild the same workspace, export again, replay the calls into the Rust receiver, and compare.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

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
const { Workspace } = await import(join(desktop, "test/starter.mjs"));
const { fakeClient } = await import(join(desktop, "test/fake-copilot.mjs"));
const { writeProfile } = await import(join(desktop, "desktop/bot-profile-files.mjs"));
const { writeFeedTaste } = await import(join(desktop, "desktop/feed-upkeep.mjs"));
const { writeJsonlFile, botDailyPath, ownerBankPath } = await import(join(desktop, "desktop/memory-tier.mjs"));
const { appendTrace, buildTraceRecord } = await import(join(desktop, "desktop/proactive-traces.mjs"));
const { exportBotBundle, inspectLocalWorkspace, runConversion, undoConversion, readBackImportedBot, canonicalJson } = convert;

const sha = (value) => createHash("sha256").update(value).digest("hex");
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const dirs = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "bk-bundles-gen-"));
  dirs.push(dir);
  return dir;
};
function makeWorkspace() {
  const dir = temp();
  const ws = new Workspace(dir, fakeClient().client, () => {});
  return { dir, ws };
}
const closeAll = (...list) => {
  for (const ws of list) {
    try {
      ws.nodeHost.close();
      ws.hostDispatch.close();
    } catch {}
  }
};

// Every file of a data folder that a move could touch, by path, as base64.
const SKIP_TOP = new Set(["workspace.json", "workspace.db", "workspace.db-wal", "workspace.db-shm", "node-convert-snapshots", "node-convert-staging", "link", "vault.json", "vault.key"]);
function tree(root) {
  const out = {};
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = join(dir, entry.name);
      const rel = relative(root, full).split("\\").join("/");
      if (SKIP_TOP.has(rel.split("/")[0]) || entry.name.includes(".tmp")) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out[rel] = readFileSync(full).toString("base64");
    }
  };
  walk(root);
  return out;
}
const stateOf = (ws) => clone(ws.state);

const golden = { scenarios: [] };

// ---- the rich source workspace ----------------------------------------------------------------------
function seedRich(ws, dir) {
  const bot = ws.addBot({ name: "Rich", role: "Everything", instructions: "You are Rich." });
  const other = ws.addBot({ name: "Other", role: "Neighbour", instructions: "You are Other." });
  const bots = ws.state.bots;
  bots.find((b) => b.id === bot).look = { avatar: "fox", color: "#aa5500", mood: "warm" };
  bots.find((b) => b.id === bot).toolPolicy = { shell: "ask", web: "allow", edit: "ask" };
  const main = ws.state.chats.find((c) => c.botId === bot && c.main);
  main.messages.push(
    { role: "user", text: "Plan the launch", time: 1700000001000, attachments: [{ id: "att-1", name: "plan.pdf", mime: "application/pdf", size: 1234 }] },
    { role: "assistant", text: "Here is a plan.", time: 1700000002000, runId: "run-rich-1", attachments: [{ id: "att-2", name: "chart.png", mime: "image/png", size: 99 }] },
  );
  main.schedules = [
    { id: "sched-1", name: "Morning Check", prompt: "Run check", cron: "0 9 * * 1-5", timezone: "America/Chicago", recurring: true, routine: true, enabled: true, nextAt: FIXED_NOW + 3600000 },
    { id: "sched-2", name: "Friday Wrap", prompt: "Wrap up", cron: "0 17 * * 5", timezone: "UTC", recurring: true, routine: true, enabled: false },
  ];
  const side = { id: "chat-side", botId: bot, title: "Side thread", time: 1700000003000, createdAt: 1700000003000, archived: true, messages: [{ role: "user", text: "Side question", time: 1700000003500 }], schedules: [], helpers: { x: 1 }, sessionId: "session-1" };
  ws.state.chats.push(side);
  ws.state.runs.push({ id: "run-rich-1", chatId: main.id, status: "done", time: 1700000002000, finished: 1700000002500, steps: [{ id: "s1", name: "Read", status: "done", input: "a", output: "b" }], reasoning: ["thinking"] });
  ws.state.runs.push({ id: "run-side-1", chatId: "chat-side", status: "done", time: 1700000003600 });
  ws.state.runs.push({ id: "run-other-1", chatId: ws.state.chats.find((c) => c.botId === other).id, status: "done", time: 1700000004000 });

  // memory, profile, taste
  ws.memory.write(bot, "- Likes launches\n- Hates Mondays");
  writeProfile(ws, bot, { file: "AGENTS.md", previous: "", text: "# Rich rules\nBe thorough." });
  writeProfile(ws, bot, { file: "PERSONALITY.md", previous: "", text: "Warm and exact." });
  writeFeedTaste(ws, bot, "Likes concise morning digests.\nSkip noisy promo cards.");
  mkdirSync(join(dir, "memory", bot, "daily"), { recursive: true });
  const record = (id, text, extra = {}) => ({ v: 1, id, kind: "world", text, confidence: 0.9, sensitivity: "normal", by: "bot", createdAt: 1700000000000, updatedAt: 1700000000000, ...extra });
  writeJsonlFile(botDailyPath(dir, bot, "2026-01-10"), [record("d1", "Daily one", { source: { type: "chat", chatId: main.id, message: 0, messageTime: 1700000001000, botId: bot }, bots: [bot] }), record("d2", "Daily two", { source: { type: "run", chatId: "chat-side", runId: "run-side-1", botId: bot }, bots: [bot] })]);
  writeJsonlFile(ownerBankPath(dir, "world"), [record("b1", "Bank fact for Rich", { bots: [bot], source: { type: "chat", chatId: main.id, message: 1, botId: bot } }), record("b2", "Bank fact for Other", { bots: [other] })]);
  const people = join(dir, "memory", "@owner", "people");
  mkdirSync(people, { recursive: true });
  writeFileSync(join(people, "index.json"), JSON.stringify([{ slug: "alice", label: "Alice Chen", relation: "colleague", bots: [bot, other] }, { slug: "carol", label: "Carol", relation: "vendor", bots: [other] }], null, 2));
  writeJsonlFile(join(people, "alice.jsonl"), [record("pa1", "Alice leads roadmap", { bots: [bot], source: { type: "chat", chatId: main.id, message: 0, botId: bot } }), record("pa2", "OTHER-PRIVATE", { bots: [other] })]);
  const groups = join(dir, "memory", "@owner", "groups");
  mkdirSync(groups, { recursive: true });
  writeFileSync(join(groups, "index.json"), JSON.stringify([{ slug: "team", label: "Team", bots: [bot] }], null, 2));
  writeJsonlFile(join(groups, "team.jsonl"), [record("g1", "The team ships Fridays", { bots: [bot] })]);
  appendTrace(ws, bot, buildTraceRecord({ runId: "run-rich-1", at: FIXED_NOW, wake: { kind: "sweep" }, outcome: "alerted", cardId: "card-1" }));

  // goals with files
  ws.state.board ??= [];
  ws.state.board.push(
    { id: "goal-top", kind: "goal", botId: bot, title: "Launch", body: "Ship it", status: "open", createdAt: 1700000000100 },
    { id: "goal-sub", kind: "goal", botId: bot, parentGoalId: "goal-top", title: "Write docs", body: "", status: "open", createdAt: 1700000000200, linkedRoutineIds: ["sched-1"] },
    { id: "goal-other", kind: "goal", botId: other, title: "Not mine", body: "", status: "open", createdAt: 1700000000300 },
  );
  const goalDir = join(dir, "goals", "goal-top");
  mkdirSync(join(goalDir, "notes"), { recursive: true });
  mkdirSync(join(goalDir, "files", "sub"), { recursive: true });
  writeFileSync(join(goalDir, "GOAL.md"), "# Launch\nShip it.\n");
  writeFileSync(join(goalDir, "progress.jsonl"), JSON.stringify({ at: 1, text: "started" }) + "\n");
  writeFileSync(join(goalDir, "notes", "n1.md"), "note one\n");
  writeFileSync(join(goalDir, "files", "att.bin"), Buffer.from(Array.from({ length: 2048 }, (_, i) => i % 251)));
  writeFileSync(join(goalDir, "files", "sub", "deep.txt"), "deep file\n");
  mkdirSync(join(dir, "goals", "goal-sub"), { recursive: true });
  writeFileSync(join(dir, "goals", "goal-sub", "GOAL.md"), "# Docs\n");

  // spaces, panels with a SQLite file, frames
  ws.state.spaces ??= [];
  ws.state.spaces.push({ id: "space-1", name: "Launch space", cards: [], updatedAt: 1700000000000 });
  ws.state.panels.push({ id: "panel-rich", spaceId: "space-1", botId: bot, key: "status", title: "Status", blocks: [{ type: "markdown", text: "All clear." }], revision: 2, updatedAt: 1700000005000 });
  const frameId = "11111111-1111-4111-8111-111111111111";
  mkdirSync(join(dir, "frames"), { recursive: true });
  writeFileSync(join(dir, "frames", frameId + ".html"), "<html><body>panel</body></html>");
  writeFileSync(join(dir, "frames", frameId + ".json"), JSON.stringify({ rows: [1, 2, 3] }));
  const db = new DatabaseSync(join(dir, "frames", frameId + ".db"));
  db.exec("PRAGMA journal_mode=DELETE; CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT); INSERT INTO notes (text) VALUES ('one'), ('two');");
  db.close();
  mkdirSync(join(dir, "frames", frameId + ".versions", "v1"), { recursive: true });
  writeFileSync(join(dir, "frames", frameId + ".versions", "live"), "v1\n");
  writeFileSync(join(dir, "frames", frameId + ".versions", "v1", "index.html"), "<html>v1</html>");
  writeFileSync(join(dir, "frames", frameId + ".versions", "v1", "version.json"), JSON.stringify({ n: 1 }));
  ws.state.frames ??= [];
  ws.state.frames.push({ id: frameId, owner: "panel:panel-rich", botId: bot, sqlite: true });
  ws.state.tasks ??= [];
  ws.state.tasks.push({ id: "task-1", botId: bot, title: "A task", status: "open" });
  ws.state.workflows ??= [];
  ws.state.workflows.push({ id: "wf-1", botId: bot, name: "Nightly", steps: [] });

  // skills of every kind
  mkdirSync(join(dir, "skills", "deploy-helper", "scripts"), { recursive: true });
  writeFileSync(join(dir, "skills", "deploy-helper", "SKILL.md"), "---\nname: Deploy Helper\ndescription: Deploys\n---\nRun the deploy.\n");
  writeFileSync(join(dir, "skills", "deploy-helper", "scripts", "go.sh"), "#!/bin/sh\necho go\n", { mode: 0o755 });
  mkdirSync(join(dir, "skills", "shared-off"), { recursive: true });
  writeFileSync(join(dir, "skills", "shared-off", "SKILL.md"), "---\nname: Shared Off\n---\nOff for Rich.\n");
  try {
    ws.integrations.saveLearnedSkill(ws.bot(bot), { name: "private-notes", description: "Learned", instructions: "Record notes." });
  } catch {}
  ws.bot(bot).skillsOff = ["Shared Off"];
  ws.save();
  return { bot, other, main: main.id, frameId };
}

// ---- the scenario: export, then a real conversion into a second workspace -------------------------------
const hostSource = { profileId: "owner-profile", serverId: "host-source", serverKey: "source-key", targetId: "host-target", targetKey: "target-key", name: "Source Mac", targetName: "Target Mac", verify: async () => {} };
function makePeers(targetWs, log) {
  return {
    available: () => true,
    hosts: async () => [{ serverId: "host-target", name: "Target Mac", pin: "pin-target" }],
    call: async (hostId, op, payload, pin) => {
      const entry = { host: hostId, op, p: clone(payload), pin };
      try {
        const result = op === "capabilities" ? targetWs.nodeHost.capabilities() : await targetWs.nodeHost.receive(hostSource, op, payload);
        entry.o = clone(result);
        if (op !== "capabilities") log.push(entry);
        return result;
      } catch (error) {
        entry.e = { message: String(error?.message ?? error), ...(error?.code ? { code: error.code } : {}) };
        log.push(entry);
        throw error;
      }
    },
  };
}

{
  const source = makeWorkspace();
  const target = makeWorkspace();
  const ids = seedRich(source.ws, source.dir);
  const before = { state: stateOf(source.ws), files: tree(source.dir) };
  const host = { serverId: "host-source", name: "Source Node" };
  const prior = [{ chatId: ids.main, scheduleId: "sched-1", enabled: true }, { chatId: ids.main, scheduleId: "sched-2", enabled: false }];
  const exported = exportBotBundle(source.ws, ids.bot, host, prior, {});
  const exportedV1 = (() => {
    try {
      return { o: clone(exportBotBundle(source.ws, ids.bot, host, prior, { schemaVersion: 1 })) };
    } catch (error) {
      return { e: String(error.message) };
    }
  })();
  const inventory = clone(inspectLocalWorkspace(source.ws));
  const targetBefore = { spaces: clone(target.ws.state.spaces) };
  const log = [];
  const peers = makePeers(target.ws, log);
  const input = { nodeName: "Rich Node", botActions: source.ws.state.bots.map((b) => (b.id === ids.bot ? { botId: b.id, action: "move", targetHostId: "host-target" } : { botId: b.id, action: "keep" })) };
  const result = await runConversion(source.ws, input, { peers });
  const job = clone(result.job);
  const moved = target.ws.state.bots.map((b) => b.id);
  const targetBot = job.items.find((i) => i.botId === ids.bot).targetBotId;
  const receipt = clone(readBackImportedBot(target.ws, target.ws.nodeHost.imports[job.items.find((i) => i.botId === ids.bot).transferId]));
  golden.scenarios.push({
    name: "rich",
    ids,
    host,
    prior,
    before,
    export: { payload: clone(exported.payload), manifest: clone(exported.manifest) },
    exportV1: exportedV1,
    inventory,
    input,
    job,
    targetBefore,
    calls: log,
    receipt,
    targetBot,
    targetBots: moved,
    targetTree: tree(target.dir),
    targetState: stateOf(target.ws),
    sourceBotsAfter: source.ws.state.bots.map((b) => b.id),
    sourceTreeAfter: tree(source.dir),
  });
  closeAll(source.ws, target.ws);
}

const text = JSON.stringify(golden);
mkdirSync(join(here, "golden"), { recursive: true });
writeFileSync(join(here, "golden/bundles.json"), text);
for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
console.log(`wrote ${golden.scenarios.length} scenarios, ${(text.length / 1024).toFixed(0)} KiB`);
process.exit(0);
