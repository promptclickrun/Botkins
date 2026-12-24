// A workspace as large as one that was used every day for months, made up from one real turn: for measuring.
//
//   node large.mjs <folder> [--bin-ready]      CHATS=1950 MESSAGES=58000 RUNS=10900 STEPS=367000 BOTS=15
//
// One turn in HELPERS had its work done by two helpers, one in HANDED gave a task to another bot, which is done by now, and one
// chat in CARDS has an old card that still asks for something. EVERY minutes a chat was used last: 60 are 24 chats a day.
// PROGRAM names the host, when it isn't the debug build.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildRust, hostFor, startRust } from "./lib.mjs";
import { startModel } from "./model.mjs";

const root = process.argv[2];
if (!root) throw new Error("Name the folder.");
if (!process.argv.includes("--bin-ready")) buildRust();
const size = (name, usual) => Number(process.env[name] ?? usual);
const [CHATS, MESSAGES, RUNS, STEPS, BOTS] = [size("CHATS", 1950), size("MESSAGES", 58000), size("RUNS", 10900), size("STEPS", 367000), size("BOTS", 15)];
const [HELPERS, HANDED, CARDS, EVERY] = [size("HELPERS", 20), size("HANDED", 45), size("CARDS", 10), size("EVERY", 60)];
mkdirSync(root, { recursive: true });
const model = await startModel((text, body) => {
  if (body.messages.at(-1)?.role === "tool") return "I looked at it, and it is fine.";
  const shell = body.tools?.map((tool) => tool.function.name).find((name) => /shell$/.test(name));
  return shell ? { tools: [{ name: shell, arguments: { command: "echo a line of output" } }] } : "Fine.";
});
const host = await startRust({ folder: root, program: process.env.PROGRAM });
const h = await hostFor(host, model);
await h.raw("setPreferences", { approval: "all" });
for (let at = 0; at < BOTS; at++) await h.raw("addBot", { name: "Bot " + String.fromCharCode(65 + at), role: "Assistant", instructions: "Answer the person directly.", color: "blue" });
const bots = await h.until(() => h.parts.bots?.length === BOTS && h.parts.bots, "the bots");
const chat = await h.raw("createChat", bots[0].id).then((made) => made?.id ?? made);
await h.turn(chat, "Look at the garden.");
await model.close?.();
await host.stop();

const db = new DatabaseSync(join(root, "data/workspace.db"));
db.exec("PRAGMA foreign_keys = OFF; PRAGMA synchronous = OFF");
const one = (sql, ...args) => JSON.parse(db.prepare(sql).get(...args).data);
const theChat = one("SELECT data FROM chats WHERE id = ?", chat);
const theRun = one("SELECT data FROM runs WHERE chat_id = ?", chat);
const theStep = db.prepare("SELECT * FROM run_steps WHERE run_id = ?").get(theRun.id);
const [asked, said] = db.prepare("SELECT data FROM messages WHERE chat_id = ? ORDER BY seq").all(chat).map((row) => JSON.parse(row.data)).filter((line, at, all) => at === 0 || at === all.length - 1);
const words = "the garden needs water in the morning and the seedlings want light near the window while the old roof waits for a dry day ".split(" ");
let seed = 1;
const dice = (below) => (seed = (seed * 48271) % 2147483647) % below;
const prose = (length) => { let text = ""; while (text.length < length) text += words[dice(words.length)] + (dice(12) ? " " : ". "); return text; };
const texts = Array.from({ length: 400 }, () => prose(200 + dice(1200)));
const outputs = Array.from({ length: 200 }, () => prose(500 + dice(5000)));
const put = {
  chat: db.prepare("INSERT INTO chats (id, sort_order, bot_id, created_at, archived, data) VALUES (?, ?, ?, ?, ?, ?)"),
  message: db.prepare("INSERT INTO messages (chat_id, seq, run_id, role, created_at, data) VALUES (?, ?, ?, ?, ?, ?)"),
  run: db.prepare("INSERT INTO runs (id, sort_order, chat_id, status, created_at, finished_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)"),
  step: db.prepare("INSERT INTO run_steps (run_id, id, seq, name, status, started_at, finished_at, input, output, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"),
  task: db.prepare("INSERT INTO tasks (id, sort_order, bot_id, chat_id, status, priority, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"),
};
const from = (table) => (db.prepare("SELECT max(sort_order) AS top FROM " + table).get().top ?? 0) + 1;
const [firstChat, firstRun] = [from("chats"), from("runs")];
const now = Date.now();
const card = (time) => ({ surfaceId: "garden", createdAt: time, components: [
  { id: "root", component: "Column", children: ["ok"] },
  { id: "ok", component: "Button", child: "label", action: { event: { name: "approve" } } },
  { id: "label", component: "Text", text: "Approve" },
] });
const id = (kind, at) => kind.padEnd(8, "0") + "-0000-4000-8000-" + String(at).padStart(12, "0");
db.exec("BEGIN");
// Every fourteenth chat is a long one.
const weights = Array.from({ length: CHATS }, (_, at) => (at % 14 === 0 ? 12 : 1));
const weight = weights.reduce((all, one) => all + one, 0);
let runs = 0, steps = 0, messages = 0;
for (let at = 0; at < CHATS; at++) {
  const chatId = id("c", at), bot = bots[at % BOTS].id, share = weights[at] / weight;
  const time = now - at * EVERY * 60_000;
  const chatRuns = Math.max(1, Math.round(RUNS * share)), lines = Math.max(chatRuns * 2, Math.round(MESSAGES * share));
  put.chat.run(chatId, firstChat + at, bot, time - 86_400_000, at % 3 ? 0 : 1, JSON.stringify({ ...theChat, id: chatId, botId: bot, title: "Chat " + at + " about the garden", time, createdAt: time - 86_400_000, ...(at % 3 === 0 && { archived: true }) }));
  let seq = 0;
  for (let turn = 0; turn < chatRuns; turn++) {
    const runId = id("e", runs), begun = time - (chatRuns - turn) * 600_000;
    const helpers = runs % HELPERS ? [] : ["one", "two"].map((name) => ({ id: "helper-" + runs + "-" + name, name: "Helper " + name, status: "Done", childWork: true, started: begun, finished: begun + 50_000, result: texts[dice(texts.length)] }));
    const handed = runs % HANDED === HANDED - 1 && { id: "handed-" + runs, taskId: id("d", runs), botId: bot, started: begun };
    if (handed) put.task.run(handed.taskId, runs, bot, chatId, "done", "normal", begun, JSON.stringify({ id: handed.taskId, title: "Look after bed " + runs, body: texts[dice(texts.length)], status: "done", botId: bot, chatId, runId: id("e", runs - 1), result: texts[dice(texts.length)], createdAt: begun, updatedAt: begun + 60_000 }));
    put.run.run(runId, firstRun + runs, chatId, "Completed", begun, begun + 60_000, JSON.stringify({ ...theRun, id: runId, chatId, title: "Look at " + turn, time: begun, finished: begun + 60_000, ...(helpers.length && { agents: helpers }), ...(handed && { taskHandoffs: [handed] }) }));
    // The turn that did a task, and one with helpers, is a long one. One in fifty of the tasks took a thousand steps.
    const worked = runs % HANDED === HANDED - 2 && (Math.floor(runs / HANDED) % 50 ? 93 : 1000);
    const many = worked || (helpers.length && 160) || Math.max(1, Math.round(STEPS / RUNS * (0.5 + dice(100) / 100)));
    for (let step = 0; step < many; step++) {
      const stepId = "call_" + step;
      put.step.run(runId, stepId, step, theStep.name, "Done", begun + step, begun + step + 1, theStep.input, outputs[dice(outputs.length)], JSON.stringify({ ...JSON.parse(theStep.data), id: stepId, started: begun + step, finished: begun + step + 1, ...(helpers.length && { agentId: helpers[step % 2].id }) }));
      steps++;
    }
    const until = Math.round((lines * (turn + 1)) / chatRuns);
    for (let first = true; seq < until; seq++, messages++, first = false) {
      const line = first ? { ...asked, text: "Look at the garden, number " + seq, time: begun, runId } : { ...said, text: texts[dice(texts.length)], time: begun + 60_000, runId };
      if (seq === 1 && at % CARDS === 0) line.a2uiSurfaces = [card(line.time)];
      put.message.run(chatId, seq, runId, line.role, line.time, JSON.stringify(line));
    }
    runs++;
  }
}
db.exec("COMMIT");
db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
console.log({ chats: CHATS, messages, runs, steps, bytes: db.prepare("SELECT page_count * page_size AS size FROM pragma_page_count, pragma_page_size").get().size, chat, bots: bots.length });
db.close();
process.exit(0);
