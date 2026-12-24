// The JavaScript host's own store, for tests/store.rs:
//   node javascript.mjs write <folder> <state.json>   writes a workspace, and what is in it as JSON
//   node javascript.mjs read <folder>                 prints what it reads from a workspace
import { mkdirSync, writeFileSync } from "node:fs";
import { SqliteWorkspaceStore } from "../../../../desktop/desktop/workspace-sqlite.mjs";

const [action, folder, out] = process.argv.slice(2);

function world() {
  const long = "long output ".repeat(100);
  const message = (role, text, more = {}) => ({ role, text, time: 1797885715193, ...more });
  return {
    settings: { model: { model: "auto" }, approval: "ask", ratio: 0.5, big: 1e21, nested: { list: [1, 2.5, null, "x"], empty: {} } },
    sections: [{ id: "s1", name: "Work" }],
    toolsNote: "a key nobody knows",
    bots: [
      { id: "bot-1", name: "Milo", role: "Helper", instructions: "", model: null, face: "idle", look: { head: "biggie" }, learnedSkills: ["a"] },
      { id: "bot-2", name: "Ada", role: "Engineer", instructions: "Be brief.", model: { model: "gpt-6", provider: "codex" }, hidden: true },
    ],
    chats: [
      {
        id: "chat-2", botId: "bot-2", title: "New chat", time: 1797885719000, createdAt: 1797885715000, messages: [], established: false,
        schedules: [{ id: "r1", name: "Daily", enabled: true, nextAt: 1797900000000, prompt: "Go" }, { name: "No id", enabled: false }, { id: "r1", name: "Same id", enabled: true }],
      },
      {
        id: "chat-1", botId: "bot-1", main: true, title: "Main chat", time: 1797885718000, archived: false, model: null, planning: { on: true }, approvals: ["k1"],
        messages: [
          message("user", "Hello Wörld 👩‍👩‍👧", { runId: "run-1", clientMessageId: "c1", attachments: [{ name: "a.txt", path: "/tmp/a.txt" }] }),
          message("assistant", "Let me look.", { runId: "run-1", interim: true }),
          message("assistant", "Done.", { runId: "run-1", botId: "bot-1", reactions: { "👍": ["owner"] } }),
          { role: "command", plain: true, time: 1797885716000, text: "Context cleared." },
          { role: "assistant", projectCard: { id: "p1" }, time: 1797885716001, text: "" },
          { role: "user", time: 1797885716002 },
          ...Array.from({ length: 20 }, (_, i) => message(i % 2 ? "assistant" : "user", "message number " + i, { runId: "run-2" })),
        ],
      },
      { id: "group", botIds: ["bot-1", "bot-2"], title: "Group", time: 5, messages: [message("user", "hi all")], group: true },
    ],
    runs: [
      { id: "run-2", chatId: "chat-1", title: "message number", time: 1797885717000, status: "Working", detail: "", steps: [] },
      {
        id: "run-1", chatId: "chat-1", title: "Hello", time: 1797885715193, status: "Completed", finished: 1797885716000, firstTokenMs: 812.5, usage: { input: 10, output: 2, cost: 0.0123 },
        model: { model: "gpt-6" }, agents: [{ id: "step-b" }], reasoning: [{ id: "t1", text: "hm" }], usedTools: ["shell"],
        steps: [
          { id: "step-a", name: "shell", label: "ls", status: "Done", started: 1, finished: 2, input: "{\"command\":\"ls\"}", output: "a\nb", source: "x" },
          { id: "step-b", name: "agent", label: "Helper", status: "Failed", started: 3, input: long, output: long, progress: "half" },
          { id: "step-a", name: "read", label: "again", status: "Done", started: 4 },
        ],
      },
    ],
    projects: [{ id: "p1", name: "Site", createdAt: 5, folders: ["/tmp"] }],
    spaces: [{ id: "today", name: "Today", builtin: "today" }, { id: "mine", name: "Mine" }],
    panels: [{ id: "panel", spaceId: "mine", botId: "bot-1", chatId: "chat-1", updatedAt: 7 }],
    tasks: [],
    workflows: [{ id: "wf", name: "Flow", enabled: false, createdAt: 9 }],
    workflowRuns: [{ id: "wr2", workflowId: "wf", status: "Done", startedAt: 11 }, { id: "wr1", workflowId: "wf", status: "Failed", startedAt: 10 }],
  };
}

if (action === "write") {
  mkdirSync(folder, { recursive: true });
  const store = new SqliteWorkspaceStore(folder);
  const state = world();
  // Runs and chats that came later stand in front: the store gives them lower numbers.
  store.save({ ...state, chats: state.chats.slice(1), runs: state.runs.slice(1) });
  store.save(state);
  store.db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;");
  store.close();
  writeFileSync(out, JSON.stringify(state));
} else {
  const store = new SqliteWorkspaceStore(folder);
  const state = store.load({ hydrateAllSteps: true });
  const search = (terms) => store.searchMessagesFts(terms);
  const orders = Object.fromEntries(["chats", "runs", "workflow_runs"].map((table) => [table, store.db.prepare(`SELECT id, sort_order FROM ${table} ORDER BY sort_order`).all().map((row) => [row.id, row.sort_order])]));
  process.stdout.write(JSON.stringify({ state, orders, found: search(["wörld"]), added: search(["pineapple"]) }));
  store.close();
}
