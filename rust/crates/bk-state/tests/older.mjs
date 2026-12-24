// Records what the JavaScript host makes of a workspace.json, for tests/older.rs:
//   node older.mjs      writes golden/older/<case>/ anew: the folder before, the rows after the
//                       JavaScript migration, what its export writes, and what it put aside
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { exportWorkspaceToJson, migrateWorkspaceFile } from "../../../../desktop/desktop/workspace-sqlite.mjs";

const golden = join(dirname(fileURLToPath(import.meta.url)), "golden", "older");
const sha = (text) => createHash("sha256").update(text).digest("hex");

const message = (role, text, more = {}) => ({ role, text, time: 1797885715193, ...more });
const bot = (id, name, more = {}) => ({ id, name, role: "Helper", instructions: "", model: null, face: "idle", ...more });

function everything() {
  const long = "long output ".repeat(100);
  const cut = "cut off " + "😀".slice(0, 1);
  return {
    settings: {
      model: { model: "auto" }, approval: "ask", ratio: 0.5, big: 1e21, small: 1e-7, nested: { list: [1, 2.5, null, "x"], empty: {} },
      realtimeComputerUse: "yes", computerUseModel: { model: "gpt-6", provider: "codex", speed: "fast" }, avatarModel: { model: "auto" },
    },
    retiredThing: { on: true },
    retiredEmpty: [],
    sections: [{ id: "s1", name: "Work" }],
    bots: [
      bot("bot-1", "Milo", { look: { head: "biggie" }, learnedSkills: ["a"], access: { all: false, projects: ["p1"], old: ["x"] } }),
      bot("bot-2", "Ada", { access: { all: "yes" } }),
      bot("bot-1", "Twin"),
      { name: "No id" },
    ],
    chats: [
      {
        id: "chat-2", botId: "bot-2", title: "New chat", time: 1797885719000, createdAt: 1797885715000, messages: [], established: false,
        schedules: [{ id: "r1", name: "Daily", enabled: true, nextAt: 1797900000000, prompt: "Go" }, { name: "No id", enabled: false }, { id: "r1", name: "Same id" }],
      },
      {
        messages: [
          message("user", "Hello Wörld 👩‍👩‍👧 \u2028 \u0007 \"quoted\" \\ud800", { runId: "run-1", clientMessageId: "c1", mentions: [{ kind: "file", id: "f" }, { kind: "space", id: "s", label: "Old" }, { kind: "gone", id: "g" }] }),
          message("assistant", cut, { runId: "run-1", interim: true }),
          message("assistant", "Done.", { runId: "run-1", botId: "bot-1", reactions: { "👍": ["owner"] }, mentions: [{ kind: "gone" }] }),
          { role: "command", plain: true, time: 1797885716000, text: "Context cleared." },
          { role: "assistant", projectCard: { id: "p1" }, time: 1797885716001.5, text: "" },
          { role: "user" },
          ...Array.from({ length: 20 }, (_, i) => message(i % 2 ? "assistant" : "user", "message number " + i, { runId: "run-2" })),
        ],
        id: "chat-1", botId: "bot-1", main: true, title: "Main chat", time: 1797885718000, archived: false, model: null, planning: { on: true }, approvals: ["k1"],
      },
      { id: "group", botIds: ["bot-1", "bot-2"], title: "Group", time: 5, messages: [message("user", "hi all")], group: true, archived: true, schedules: [] },
    ],
    runs: [
      { id: "run-2", chatId: "chat-1", title: "message number", time: 1797885717000, status: "Stopped", detail: "", steps: [] },
      {
        id: "run-1", chatId: "chat-1", title: "Hello", time: 1797885715193, status: "Completed", finished: 1797885716000, firstTokenMs: 812.5, usage: { input: 10, output: 2, cost: 0.0123 },
        model: { model: "gpt-6" },
        steps: [
          { id: "step-a", name: "shell", label: "ls", status: "Done", started: 1, finished: 2, input: "{\"command\":\"ls\"}", output: "a\nb", more: true, source: "x" },
          { id: "step-b", name: "agent", label: "Helper", status: "Failed", started: 3, input: long, output: cut, progress: "half" },
          { id: "step-a", name: "read", label: "again", status: "Done", started: 4, input: { not: "text" } },
        ],
      },
      { chatId: "group", status: "Completed" },
    ],
    pendingMessages: { "chat-1": [{ text: "next", mentions: [{ kind: "wiki", id: "w" }, { kind: "space", label: "Old" }] }], group: [] },
    projects: [{ id: "p1", name: "Site", createdAt: 5, folders: ["/tmp"] }, { id: "p2", name: "Plain" }],
    spaces: [{ id: "today", name: "Today", builtin: "today" }, { id: "mine", name: "Mine" }, null],
    panels: [{ id: "panel", spaceId: "mine", botId: "bot-1", chatId: "chat-1", updatedAt: 7 }],
    tasks: [],
    notes: [{ id: "n1", botId: "bot-1", kind: "fact", at: 3, text: "x" }, null],
    workflows: [{ id: "wf", name: "Flow", enabled: false, createdAt: 9 }],
    workflowRuns: [{ id: "wr2", workflowId: "wf", status: "Done", startedAt: 11 }, { id: "wr1", workflowId: "wf", status: "Failed", startedAt: 10 }],
    toolPolicies: {
      "bot-1": { families: { shell: "off", web: "nonsense" }, tools: { ls: "deferred" } },
      "bot-2": "not an object",
      routines: { r1: { mac_mail: { scope: "read", updatedAt: 5.9 }, "composio:gmail": "Write" } },
      spaces: { mine: { mac_mail: { scope: "nothing" } } },
    },
    toolUsage: { "bot-1": { ls: { count: 3.7, lastUsed: 12 }, cat: { count: 9, last_used: 4 }, bad: 1 } },
    toolsNote: "a key nobody knows",
  };
}

// Early workspaces granted access to groups of projects.
function grants() {
  return {
    settings: {},
    areas: [{ id: "a1", name: "Home" }, { id: "a2", name: "Work" }],
    bots: [bot("bot-1", "Milo", { access: { all: false, projects: ["p3"], areas: ["a1", "nope"] } }), bot("bot-2", "Ada", { access: { areas: ["nope"] } })],
    chats: [],
    projects: [{ id: "p1", name: "One", areaId: "a1" }, { id: "p2", name: "Two", areaId: "a2" }, { id: "p3", name: "Three", areaId: "a1" }],
  };
}

// Turns that were under way, with their progress beside the file.
function checkpoints(folder) {
  const base = "11111111-2222-4333-8444-555555555555";
  const turn = (n) => ({
    chat: { id: `chat-${n}`, botId: "bot-1", title: `Chat ${n}`, time: 1, messages: [message("user", "go", { runId: `run-${n}` }), message("assistant", "partial", { runId: `run-${n}`, interim: true })] },
    run: { id: `run-${n}`, chatId: `chat-${n}`, status: "Working", time: 1, steps: [] },
  });
  const turns = [1, 2, 3, 4, 5].map(turn);
  const write = (run, data, digest) => {
    mkdirSync(join(folder, "turn-checkpoints"), { recursive: true });
    const text = JSON.stringify(data);
    writeFileSync(join(folder, "turn-checkpoints", sha(JSON.stringify([base, run])) + ".json"), `{"digest":"${digest ?? sha(text)}","data":${text}}`);
  };
  const progress = (n, more = {}) => {
    const { chat, run } = turns[n - 1];
    const { messages: _, ...fields } = chat;
    return {
      run: { ...run, detail: "further", steps: [{ id: "s1", name: "shell", status: "Running", started: 2, input: "ls" }] },
      chat: { ...fields, title: `Chat ${n} on` },
      from: 1,
      messages: [message("assistant", "I looked. 😀", { runId: run.id, interim: true }), message("assistant", "And found.", { runId: run.id })],
      ...more,
    };
  };
  write("run-1", progress(1));
  write("run-2", progress(2), "0".repeat(64)); // damaged: passed over
  write("run-3", progress(3, { from: 9 })); // doesn't fit the chat: passed over
  writeFileSync(join(folder, "turn-checkpoints", sha(JSON.stringify([base, "run-4"])) + ".json"), "{\"digest\":");
  return { settings: {}, bots: [bot("bot-1", "Milo")], chats: turns.map((t) => t.chat), runs: turns.map((t) => t.run), turnCheckpointBase: base };
}

// The least a file can hold, with collections that are there and empty.
const minimal = () => ({ bots: [], chats: [], projects: [], spaces: [], panels: [], tasks: [], notes: [], workflows: [], workflowRuns: [] });

const TABLES = {
  kv: "rowid", bots: "sort_order, rowid", chats: "sort_order, rowid", messages: "chat_id, seq", routines: "chat_id, seq", runs: "sort_order, rowid",
  run_steps: "run_id, seq", tasks: "sort_order, rowid", notes: "sort_order, rowid", projects: "sort_order, rowid", spaces: "sort_order, rowid",
  panels: "sort_order, rowid", workflows: "sort_order, rowid", workflow_runs: "sort_order, rowid", bot_tool_policy: "bot_id, scope, target",
  scope_tool_policy: "scope_kind, scope_id, target", tool_usage: "bot_id, tool",
};

function rows(database) {
  const db = new DatabaseSync(database);
  const out = {};
  for (const [table, order] of Object.entries(TABLES)) {
    out[table] = db.prepare(`SELECT ${table === "kv" ? "key, value" : "*"} FROM ${table} ORDER BY ${order}`).all().map((row) => Object.values(row));
  }
  db.close();
  return out;
}

for (const [name, make] of Object.entries({ everything, grants, checkpoints, minimal })) {
  const target = join(golden, name);
  rmSync(target, { recursive: true, force: true });
  const input = join(target, "input");
  mkdirSync(input, { recursive: true });
  writeFileSync(join(input, "workspace.json"), JSON.stringify(make(input)));
  const work = mkdtempSync(join(tmpdir(), "botkins-older-"));
  cpSync(input, work, { recursive: true });
  const { counts } = migrateWorkspaceFile(work);
  writeFileSync(join(target, "rows.json"), JSON.stringify({ counts, rows: rows(join(work, "workspace.db")) }, null, 1) + "\n");
  exportWorkspaceToJson(work, join(target, "export.json"));
  if (existsSync(join(work, "archived-records.json"))) writeFileSync(join(target, "archived-records.json"), readFileSync(join(work, "archived-records.json")));
  rmSync(work, { recursive: true, force: true });
  console.log(name, JSON.stringify(counts));
}
