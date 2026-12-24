// Somebody comes from the JavaScript host with another harness: every bot runs on Botkins from the first turn.
//
// The JavaScript host makes the conversations itself, on each harness it had: a chat and a routine's run, and a task that
// waits. Then older snapshots' marks are put on the bot, the chat, the routine and the task too, and the Rust host opens
// the folder.
// The first turn of each must end well, on the same model of the same plan, and the chat's bot must be told what was said
// before, once. What ran on another harness keeps that name in the usage. A choice that an older app still sends changes nothing.
//
// A chat on an agent that runs itself (Grok, Kiro, Antigravity, fx) goes on in the agent's own session, asks before a
// command as before, and moves to another model and back with the conversation told once. The agent is a stand-in.
//
// Pi has to be on this computer for its cases. The harnesses that would need somebody's sign-in (Copilot's runtime, Codex,
// Claude Code, OpenCode) are not started: their cases are a folder of the Botkins harness that is given their names, in the
// places and the shape in which the JavaScript host keeps them (desktop/desktop/providers/sessions.mjs).
//
//   node harness-move.mjs [--bin-ready]     ONLY=<words of the cases to run>
//   BOTKINS_TEST_DESKTOP=<desktop folder of 0.18.2> takes the JavaScript host of that version.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { buildRust, hostFor, MODEL, phone, startJs, startRust } from "./lib.mjs";
import { startModel } from "./model.mjs";

if (!process.argv.includes("--bin-ready")) buildRust();
const env = { BOTKINS_PROVIDERS: "openrouter,foundry,openai-api,pi,botkins", BOTKINS_KEY_SOURCE: "none" };
const FIRST = "Remember the word marmalade.", ANSWER = "I keep the word marmalade in mind.", SECOND = "Which word was it?";
const PLAN = { provider: "openai-api", model: MODEL };
/** What the person had chosen, who ran the turns, and the name that the chat's session is given when that one can't be started. */
const CASES = [
  { harness: "botkins", engine: "botkins", ran: "botkins" },
  { harness: "botkins", engine: "next", ran: "botkins" },
  { harness: "botkins", engine: "legacy", ran: "legacy" },
  { harness: "botkins", engine: "standard", ran: "legacy" },
  { harness: "pi", engine: "botkins", ran: "pi" },
  { harness: "pi", engine: "legacy", ran: "pi" },
  // An endpoint with a key has no program of its own, so there it was Pi that ran it.
  { harness: "provider", engine: "botkins", ran: "pi" },
  { harness: "provider", engine: "standard", ran: "pi" },
  { harness: "copilot", engine: "botkins", ran: "copilot", named: true },
  { harness: "copilot", engine: "legacy", ran: "copilot", named: true },
  ...["codex", "claude", "opencode"].map((ran) => ({ harness: "provider", engine: "botkins", ran, named: true })),
];
const nameOf = ({ harness, engine, ran }) => `harness ${harness}, engine ${engine}, run by ${ran}`;
const said = (message) => (typeof message.content === "string" ? message.content : (message.content ?? []).map((part) => part.text ?? "").join(""));
const times = (text, part) => text.split(part).length - 1;

/** Changes rows as an older version left them. `change` gives the row back. Says how many rows each table has. */
function rewrite(root, tables) {
  const db = new DatabaseSync(join(root, "data/workspace.db"));
  try {
    return Object.fromEntries(Object.entries(tables).map(([table, change]) => {
      const rows = db.prepare(`SELECT rowid, data FROM ${table}`).all();
      for (const { rowid, data } of rows) db.prepare(`UPDATE ${table} SET data = ? WHERE rowid = ?`).run(JSON.stringify(change(JSON.parse(data))), rowid);
      return [table, rows.length];
    }));
  } finally {
    db.close();
  }
}

/** A run as it is kept: an app is told less of it. */
function kept(root, id) {
  const db = new DatabaseSync(join(root, "data/workspace.db"), { readOnly: true });
  try {
    return db.prepare("SELECT data FROM runs").all().map((row) => JSON.parse(row.data)).find((run) => run.id === id);
  } finally {
    db.close();
  }
}

async function trial(one) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bk-harness-")));
  const model = await startModel((text) => (/Reply with the title/.test(text) ? "A word" : text.includes(FIRST) && !text.includes(SECOND) ? ANSWER : "Done."));
  const finished = (h, chat, before) => h.until(() => h.parts.runs?.find((run) => run.chatId === chat && !before.has(run.id) && !["Working", "Queued"].includes(run.status)), "the run to end", 60000);
  const runs = (h) => new Set(h.parts.runs?.map((run) => run.id));
  let host;
  try {
    host = await startJs({ folder: root, env });
    let h = await hostFor(host, model);
    // As the app's own Settings › Harness saves it.
    await h.raw("setPreferences", { harness: one.named ? "botkins" : one.harness });
    await h.raw("setPreferences", { harnessEngine: one.named ? "botkins" : one.engine });
    await h.raw("addBot", { name: "Robin", role: "Helper", instructions: "Do what is asked.", color: "blue" });
    const bot = await h.until(() => h.parts.bots?.find((bot) => bot.name === "Robin"), "the bot");
    const made = await h.raw("createChat", bot.id);
    const chat = made.id ?? made;
    await h.until(() => h.chat(chat), "the chat");
    await h.turn(chat, FIRST);
    const first = h.parts.runs.find((run) => run.chatId === chat);
    assert.equal(first.status, "Completed", "the turn on the JavaScript host: " + JSON.stringify(first.error ?? first.status));
    const routine = await h.raw("createRoutine", { botId: bot.id, name: "Morning", prompt: "Say good morning.", cadence: { kind: "daily", time: "07:30" }, timezone: "UTC", deliver: { to: "none" } });
    const routineId = routine?.id ?? routine;
    await h.raw("runRoutine", routineId);
    await h.until(async () => (await h.raw("routineRuns", routineId))?.runs?.[0]?.status === "Completed", "the routine's run", 60000);
    const task = await h.raw("saveTask", { title: "Write the report", body: "A short report.", botId: bot.id, status: "later" });
    const taskId = task?.id ?? task;
    const { pairing } = h;
    h.client.stop();
    await host.stop();
    if (!one.named) assert.equal(kept(root, first.id).model.harness, one.ran, "who ran it on the JavaScript host");

    const mark = (row) => ({ ...row, harness: one.harness, harnessEngine: one.engine, ...(row.model && typeof row.model === "object" && { model: { ...row.model, harness: one.harness, harnessEngine: one.engine } }) });
    // Of a session: the name of who ran it, where the Botkins harness's is.
    const renamed = (holder) => {
      if (!one.named || !holder.sessionProvider) return holder;
      const { botkins, ...others } = holder.sessions ?? {};
      return { ...holder, sessionProvider: one.ran, ...(botkins && { sessions: { ...others, [one.ran]: botkins } }) };
    };
    // And that harness never had the conversation.
    if (one.named) for (const file of readdirSync(join(root, "data/botkins-harness"), { recursive: true })) if (/(^|[\\/])(sessions|engines)\.json$/.test(file)) rmSync(join(root, "data/botkins-harness", file));
    const held = { ...PLAN, harness: one.harness, harnessEngine: one.engine };
    const marked = rewrite(root, {
      bots: (row) => ({ ...mark(row), model: held }),
      chats: (row) => ({ ...renamed(mark(row)), model: held }),
      routines: (row) => ({ ...mark(row), model: held }),
      tasks: (row) => ({ ...mark(row), model: held }),
      runs: (row) => (one.named && row.model?.harness ? { ...row, model: { ...row.model, harness: one.ran } } : row),
    });
    for (const [table, rows] of Object.entries(marked)) assert.ok(rows, "nothing in " + table);
    const setting = (change) => {
      const db = new DatabaseSync(join(root, "data/workspace.db"));
      try {
        const row = db.prepare("SELECT value FROM kv WHERE key = 'settings'").get();
        const settings = JSON.parse(row.value);
        if (change) db.prepare("UPDATE kv SET value = ? WHERE key = 'settings'").run(JSON.stringify(change(settings)));
        return settings;
      } finally {
        db.close();
      }
    };
    setting((settings) => ({ ...settings, harness: one.harness, harnessPicked: true, harnessEngine: one.engine, harnessEnginePicked: true }));

    host = await startRust({ folder: root, env });
    const back = await phone(host, undefined, pairing);
    h = { ...back, raw: (method, ...args) => back.client.call(method, ...args), chat: (id) => back.parts.chats?.find((chat) => chat.id === id) };
    await h.until(() => h.parts.settings && h.parts.runs && h.chat(chat), "the phone's parts");
    const { settings } = h.parts;
    assert.deepEqual([settings.harness, settings.harnessEngine, settings.harnessOptions], ["botkins", "next", ["botkins"]], "what an app is told");
    assert.deepEqual((await h.raw("harnesses")).map((program) => program.id), ["botkins"]);

    // The first turn of the chat: the same model, and the conversation before it told once.
    let before = runs(h), asked = model.asked.length;
    await h.raw("send", chat, SECOND);
    const next = await finished(h, chat, before);
    assert.equal(next.status, "Completed", JSON.stringify(next.error ?? next));
    const { provider, model: id, harness } = (await h.until(() => kept(root, next.id)?.status === "Completed" && kept(root, next.id), "the run to be saved")).model;
    assert.deepEqual([provider, id, harness], [PLAN.provider, PLAN.model, "botkins"]);
    const request = model.asked.slice(asked).find((ask) => ask.last.includes(SECOND));
    assert.ok(request, "the model was asked");
    const told = request.body.messages.map(said).join("\n");
    assert.deepEqual([times(told, FIRST), times(told, ANSWER)], [1, 1], "what was said before is told once");
    // And the one after it, which goes on with that session.
    before = runs(h), asked = model.asked.length;
    await h.raw("send", chat, "Thank you.");
    assert.equal((await finished(h, chat, before)).status, "Completed");
    const after = model.asked.slice(asked).find((ask) => ask.last.includes("Thank you.")).body.messages.map(said).join("\n");
    assert.deepEqual([times(after, FIRST), times(after, ANSWER), times(after, SECOND)], [1, 1, 1], "nothing is told twice");

    // The routine, and a task that had a harness named on it.
    const ran = (await h.raw("routineRuns", routineId)).runs.length;
    await h.raw("runRoutine", routineId);
    const run = await h.until(async () => { const { runs } = await h.raw("routineRuns", routineId); return runs.length > ran && runs[0].status !== "Working" && runs[0]; }, "the routine's run", 60000);
    assert.equal(run.status, "Completed", JSON.stringify(run));
    await h.raw("startTask", taskId);
    const worked = await h.until(() => ["review", "blocked"].includes(h.parts.tasks?.find((task) => task.id === taskId)?.status) && h.parts.tasks.find((task) => task.id === taskId), "the task's work", 60000);
    for (const [what, id] of [["routine", run.id], ["task", h.parts.runs.findLast((run) => run.taskId === taskId || run.chatId === worked.chatId)?.id]]) {
      const done = await h.until(() => kept(root, id)?.status !== "Working" && kept(root, id), "the run of the " + what);
      assert.deepEqual([done.status, done.model.provider, done.model.model, done.model.harness], ["Completed", PLAN.provider, PLAN.model, "botkins"], what);
    }

    // History keeps its names.
    const report = await h.raw("usage", 7);
    const harnesses = new Set(report.byHarness.map((row) => row.harness));
    assert.ok(harnesses.has(one.ran) && harnesses.has("botkins"), "the usage names " + [...harnesses]);

    // What an older app may still send.
    const chosen = ["harness", "harnessPicked", "harnessEngine", "harnessEnginePicked"];
    const was = setting();
    for (const harness of ["botkins", "pi", "provider", "copilot", "omp"]) await h.raw("setPreferences", { harness });
    for (const harnessEngine of ["next", "standard", "botkins", "legacy"]) await h.raw("setPreferences", { harnessEngine });
    h.client.stop();
    await host.stop();
    const is = setting();
    for (const key of chosen) assert.deepEqual(is[key], was[key], key);
    console.log("same " + nameOf(one));
    return true;
  } catch (error) {
    console.log("FAIL " + nameOf(one) + "\n   " + error.message.split("\n").slice(0, 40).join("\n   ") + "\n   " + (host?.log().slice(-1500) ?? ""));
    return false;
  } finally {
    await host?.kill().catch(() => {});
    await model.close();
    if (!process.env.KEEP) rmSync(root, { recursive: true, force: true });
  }
}

/** The agents that run a conversation themselves, and the stand-in that each of them is here. */
const AGENTS = ["grok", "kiro", "antigravity", "fx"];
const STANDIN = fileURLToPath(new URL("../../crates/bk-acp/tests/standin.mjs", import.meta.url));
async function agent(provider) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bk-harness-")));
  const model = await startModel((text) => (/Reply with the title/.test(text) ? "A word" : "Done."));
  const state = join(root, "standin");
  mkdirSync(state);
  const program = join(root, "standin-agent");
  writeFileSync(program, `#!/bin/sh\nexec '${process.execPath}' '${STANDIN}' "$@"\n`, { mode: 0o755 });
  const own = { ...env, BOTKINS_PROVIDERS: env.BOTKINS_PROVIDERS + "," + provider, STANDIN_HOME: state, ["BOTKINS_" + provider.toUpperCase() + "_BINARY"]: program };
  const heard = (method) => readFileSync(join(state, "seen.jsonl"), "utf8").trim().split("\n").map(JSON.parse).filter((entry) => entry.method === method);
  const words = (entry) => entry.params.prompt[0].text;
  let host;
  try {
    /** Sends a message and waits for its run, answering the cards it puts up. Gives the run and the cards. */
    const turn = async (h, chat, text) => {
      const before = new Set(h.parts.runs?.map((run) => run.id));
      const cards = [];
      await h.client.call("send", chat, text);
      const run = await h.until(async () => {
        for (const card of h.parts.live?.requests ?? []) {
          if (card.kind !== "permission" || cards.some((seen) => seen.id === card.id)) continue;
          cards.push(card);
          await h.client.call("respond", card.id, { action: "approve", reviewed: true });
        }
        return h.parts.runs?.find((run) => run.chatId === chat && !before.has(run.id) && !["Working", "Queued", "Needs you"].includes(run.status));
      }, "the run of " + text, 60000);
      assert.equal(run.status, "Completed", text + ": " + JSON.stringify(run.detail ?? run.error ?? run.status));
      return { run, cards };
    };
    const reply = async (h, chat) => (await h.client.call("link.messages", chat, 1e6, 200)).messages.findLast((message) => message.role === "assistant")?.text;

    host = await startJs({ folder: root, env: own });
    let h = await hostFor(host, model);
    await host.call("setProviderEnabled", [provider, true]); // Only the computer may add one.
    await h.client.call("setPreferences", { approval: "ask" });
    await h.client.call("addBot", { name: "Robin", role: "Helper", instructions: "Do what is asked.", color: "blue" });
    const bot = await h.until(() => h.parts.bots?.find((bot) => bot.name === "Robin"), "the bot");
    const made = await h.client.call("createChat", bot.id);
    const chat = made.id ?? made;
    await h.until(() => h.chat(chat), "the chat");
    await h.client.call("setModel", "chat", chat, { provider, model: "standin-1" });
    await turn(h, chat, "marmalade");
    // An agent has its own clock: with no time zone of the person's, neither host adds a line for it.
    const unclocked = () => assert.doesNotMatch(words(heard("session/prompt").at(-1)), /\n\[(Botkins time|Time zone:)/);
    unclocked();
    const session = heard("session/prompt").at(-1).params.sessionId;
    const { pairing } = h;
    h.client.stop();
    await host.stop();

    host = await startRust({ folder: root, env: own });
    const back = await phone(host, undefined, pairing);
    h = { ...back, chat: (id) => back.parts.chats?.find((chat) => chat.id === id) };
    await h.until(() => h.parts.runs && h.chat(chat), "the phone's parts");
    const listed = (await host.call("providers", [true])).find((status) => status.id === provider);
    assert.deepEqual([listed?.enabled, listed?.connected], [true, true], JSON.stringify(listed));

    // The chat goes on in the agent's own session, and the plan's model isn't asked.
    const asked = model.asked.filter((ask) => !/Reply with the title/.test(ask.last)).length;
    const next = await turn(h, chat, "quince");
    assert.equal(await reply(h, chat), "Hello quince");
    unclocked();
    assert.equal(heard("session/load").at(-1)?.params.sessionId, session, "the session of the JavaScript host's turn");
    assert.equal(heard("session/prompt").at(-1).params.sessionId, session);
    const saved = await h.until(() => kept(root, next.run.id)?.status === "Completed" && kept(root, next.run.id), "the run to be saved");
    assert.deepEqual([saved.model.provider, saved.model.model, saved.model.harness], [provider, "standin-1", provider]);
    assert.equal(model.asked.filter((ask) => !/Reply with the title/.test(ask.last)).length, asked, "another plan was asked");

    // A command asks first, and with every approval given it doesn't.
    const card = await turn(h, chat, "tool");
    assert.deepEqual(card.cards.map((one) => one.label), ["Shell command"]);
    assert.equal(await reply(h, chat), "did it");
    await h.client.call("setPreferences", { approval: "all" });
    assert.deepEqual((await turn(h, chat, "tool")).cards, []);
    assert.equal(await reply(h, chat), "did it");
    // Botkins' own tools are offered to the agent over the bridge.
    const offered = heard("session/load").at(-1).params.mcpServers.map((server) => server.name);
    assert.ok(offered.includes("botkins"), "offered " + offered);

    // To another model and back: each hears what it hadn't, once.
    await h.client.call("setModel", "chat", chat, PLAN);
    const before = model.asked.length;
    await turn(h, chat, "Say the fruit.");
    const told = model.asked.slice(before).find((ask) => ask.last.includes("Say the fruit.")).body.messages.map(said).join("\n");
    assert.deepEqual([times(told, "Hello marmalade"), times(told, "Hello quince")], [1, 1], "what the agent said is told to the model once");
    await h.client.call("setModel", "chat", chat, { provider, model: "standin-1" });
    await turn(h, chat, "medlar");
    assert.equal(await reply(h, chat), "Hello medlar");
    assert.equal(times(words(heard("session/prompt").at(-1)), "Say the fruit."), 1, "what the model heard is told to the agent once");
    h.client.stop();
    console.log("same " + provider);
    return true;
  } catch (error) {
    console.log("FAIL " + provider + "\n   " + error.message.split("\n").slice(0, 40).join("\n   ") + "\n   " + (host?.log().slice(-1500) ?? ""));
    return false;
  } finally {
    await host?.kill().catch(() => {});
    await model.close();
    if (!process.env.KEEP) rmSync(root, { recursive: true, force: true });
  }
}

const only = (name) => name.includes(process.env.ONLY ?? "");
const cases = [...CASES.filter((one) => only(nameOf(one))).map((one) => () => trial(one)), ...AGENTS.filter(only).map((provider) => () => agent(provider))];
const done = [];
const waiting = [...cases];
await Promise.all(Array.from({ length: Number(process.env.AT ?? 4) }, async () => { for (let one; (one = waiting.shift()); ) done.push(await one()); }));
const failed = done.filter((good) => !good).length;
console.log(failed ? failed + " of " + cases.length + " differ" : "Every harness moved to Botkins (" + cases.length + " cases).");
process.exit(failed ? 1 : 0);
