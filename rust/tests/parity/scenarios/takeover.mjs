// What no other scenario leaves behind, for takeover.mjs: work that was under way when the app was
// quit or killed, a long history, and a database whose last changes are still in its -wal file.
// `kill` ends the filling host as a crash would; `after` changes the folder while no host has it.
import assert from "node:assert/strict";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { exportWorkspaceToJson } from "../../../../desktop/desktop/workspace-sqlite.mjs";
import { answered, browser, HOST, knowsGuests } from "../guest-lib.mjs";

const title = (text) => text.startsWith("<conversation>") && text.endsWith("Reply with the title.");
const nameOf = (tool) => tool.function.name.replace(/^botkins(?:-[0-9a-f]{16})?_/, "");
/** One word of the reply, and then nothing more for as long as the test runs. */
const hangs = { text: "Thinking it over, slowly.", pace: 600000 };
const answers = (text) => (title(text) ? "A long wait" : text.includes("Take your time") ? hangs : "Done.");

const setup = async (h, name) => {
  await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer the person directly.", color: "blue" });
  const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Robin"), "the new bot");
  const made = await h.raw("createChat", bot.id);
  const id = made?.id ?? made;
  await h.until(() => h.chat(id), "the new chat");
  if (name) await h.raw("renameChat", id, name);
  return { bot, id };
};
const underWay = async (h, id, text = "Take your time.") => {
  await h.raw("send", id, text);
  await h.until(() => h.model.asked.some((one) => one.last.includes("Take your time")), "the model to be asked", 30000);
  await h.until(() => h.parts.live?.streams?.[id], "the reply to begin", 30000);
};

const cutOff = (how, kill) => ({
  name: "a turn under way when the app was " + how,
  kill,
  strict: true,
  model: answers,
  async run(h) {
    const { id } = await setup(h, "Cut off");
    await h.turn(id, "Hello.");
    await underWay(h, id);
    await h.sleep(500);
  },
});

/** The guest of the busy workspace, as their browser remembers it. */
const visitor = {};
const forGuest = (body) => String(body.messages[0].content).includes("answering in the channel");

export default [
  {
    // Everything a workspace can be in the middle of, at once. (A guest's message that is still to be answered is in
    // guests-back.mjs: only this version goes on with it.)
    name: "a busy workspace: turns under way, stopped and waiting, a guest, a channel, a project and routines",
    host: HOST,
    kill: true,
    strict: true,
    model(text, body) {
      if (title(text)) return "A busy day";
      if (forGuest(body)) return "We open on Monday.";
      if (text.includes("Take your time")) return hangs;
      if (text.includes("Run the check")) return { text: "Let me look.", tools: [{ name: body.tools.find((tool) => nameOf(tool) === "shell").function.name, arguments: { command: "echo garden", description: "Say garden" } }] };
      return "Done.";
    },
    async run(h) {
      const { bot, id: finished } = await setup(h, "Finished");
      await h.turn(finished, "Hello.");
      await h.turn(finished, "And again.");
      await h.raw("addBot", { name: "Wren", role: "Researcher", instructions: "Look things up.", color: "green" });
      const wren = await h.until(() => h.parts.bots?.find((one) => one.name === "Wren"), "the second bot");
      const chat = async (name) => {
        const made = await h.raw("createChat", bot.id);
        const id = made?.id ?? made;
        await h.until(() => h.chat(id), "chat " + name);
        await h.raw("renameChat", id, name);
        return id;
      };
      const project = await h.raw("createProject", { name: "Bike shop", description: "Everything for opening day." });
      await h.raw("saveProjectNote", project, { kind: "decision", text: "Open on Monday at 9" });
      await h.raw("saveTask", { title: "Order the sign", body: "Find three makers.", projectId: project });
      const routine = async (name, prompt, time) => {
        const made = await h.raw("createRoutine", { botId: bot.id, name, prompt, cadence: { kind: "daily", time }, timezone: "UTC", deliver: { to: "none" } });
        return made?.id ?? made?.chatId ?? made;
      };
      const ran = await routine("Morning", "Say good morning.", "07:30");
      await h.raw("runRoutine", ran);
      await h.until(async () => (await h.raw("routineRuns", ran))?.runs?.[0]?.status === "Completed", "the routine run", 60000);
      await h.raw("setRoutineEnabled", await routine("Evening", "Say good evening.", "19:00"), false);

      const channel = await h.raw("createTopicChannel", [bot.id, wren.id], "Shop plans", "Open the bike shop");
      await h.raw("channelWork.saveGoal", channel, { text: "Ship on Monday" });
      await h.until(async () => (await h.raw("guestLinks", channel)).ready, "an address for guests", 30000);
      const made = await h.raw("createGuestLink", channel, { name: "Maya", access: "write" });
      const guest = browser(made.url, (visitor.kept = {}));
      visitor.url = made.url;
      await guest.enter("Maya");
      await guest.call("send", { key: "k1", text: "@Robin when do you open?" });
      const said = async (count) => (await h.raw("link.messages", channel, 1e6, 200)).messages.filter((one) => one.role === "assistant").length >= count;
      await h.until(() => said(1), "the answer to the guest", 60000);
      await h.idle(channel);
      guest.close();

      const stopped = await chat("Stopped");
      const asked = () => h.model.asked.filter((one) => one.last.includes("Take your time")).length;
      const slow = async (id) => {
        const before = asked();
        await h.raw("send", id, "Take your time.");
        await h.until(() => asked() > before && h.parts.live?.streams?.[id], "a slow reply", 30000);
      };
      await slow(stopped);
      await h.raw("stop", stopped);
      await h.idle(stopped);
      const approval = await chat("Approval");
      await h.raw("send", approval, "Run the check.");
      await h.until(() => h.parts.live?.requests?.some((one) => one.chatId === approval), "the approval", 60000);
      const working = await chat("Working");
      await slow(working);
      await h.raw("send", working, "And then this.", { delivery: "queue" });
      await h.until(() => h.parts.live?.queued?.[working]?.length === 1, "the waiting message", 30000);
      await h.sleep(500);
    },
    async reads(client, parts) {
      const channel = parts.chats.find((one) => one.topic || one.botIds?.length === 2);
      if (!(await knowsGuests(client, channel.id))) return {};
      const guest = browser(visitor.url, visitor.kept);
      try {
        const entered = await answered(() => guest.enter());
        const view = await answered(() => guest.call("view"));
        assert.ok(view.ok?.view?.messages.length, JSON.stringify({ entered, view }).slice(0, 300));
        return { guest: { entered, view }, "the channel's links": await client.call("guestLinks", channel.id) };
      } finally {
        guest.close();
      }
    },
  },
  cutOff("killed", true),
  cutOff("quit", false),
  {
    name: "messages waiting behind a turn",
    kill: true,
    strict: true,
    model: answers,
    async run(h) {
      const { id } = await setup(h, "Queue");
      await underWay(h, id);
      await h.raw("send", id, "And then this.", { delivery: "queue" });
      await h.raw("send", id, "And this after it.", { delivery: "queue" });
      await h.until(() => h.parts.live?.queued?.[id]?.length === 2, "two waiting messages", 30000);
      await h.sleep(500);
    },
  },
  {
    name: "a question waiting for the person",
    kill: true,
    strict: true,
    model: (text, body) => {
      if (title(text)) return "A route";
      const ask = body.tools?.find((one) => nameOf(one) === "ask_person")?.function;
      return { tools: [{ name: ask.name, arguments: { question: "Pick a route", options: [{ label: "Hill" }, { label: "Lake" }], allowCustom: false } }] };
    },
    async run(h) {
      const { id } = await setup(h, "Question");
      await h.raw("send", id, "Ask which route to take.");
      await h.until(() => h.parts.live?.requests?.find((one) => one.chatId === id), "the question", 30000);
      await h.sleep(500);
    },
  },
  {
    name: "a routine that runs, one that is paused and one at work",
    kill: true,
    strict: true,
    model: answers,
    async run(h) {
      const { bot } = await setup(h);
      const routine = async (name, prompt, time) => {
        const made = await h.raw("createRoutine", { botId: bot.id, name, prompt, cadence: { kind: "daily", time }, timezone: "UTC", deliver: { to: "none" } });
        return made?.id ?? made?.chatId ?? made;
      };
      const ran = await routine("Morning", "Say good morning.", "07:30");
      await h.raw("runRoutine", ran);
      await h.until(async () => (await h.raw("routineRuns", ran))?.runs?.[0]?.status === "Completed", "the routine run", 60000);
      const paused = await routine("Evening", "Say good evening.", "19:00");
      await h.raw("setRoutineEnabled", paused, false);
      const working = await routine("Slow", "Take your time.", "12:00");
      await h.raw("runRoutine", working);
      await h.until(() => h.model.asked.some((one) => one.last.includes("Take your time")), "the slow routine", 30000);
      await h.sleep(1000);
    },
  },
  {
    name: "a chat of 5,000 messages",
    strict: true,
    model: answers,
    async run(h) {
      const { id } = await setup(h, "Long");
      await h.turn(id, "Hello.");
    },
    // The history is written straight into the database: 2,499 turns would take an hour.
    after(root) {
      const db = new DatabaseSync(join(root, "data", "workspace.db"));
      const chat = db.prepare("SELECT id FROM chats WHERE json_extract(data, '$.main') IS NULL").get().id;
      const rows = db.prepare("SELECT seq, run_id, role, created_at, data FROM messages WHERE chat_id = ? ORDER BY seq").all(chat);
      const [asked, said] = ["user", "assistant"].map((role) => rows.findLast((row) => row.role === role));
      const add = db.prepare("INSERT INTO messages (chat_id, seq, run_id, role, created_at, data) VALUES (?, ?, ?, ?, ?, ?)");
      db.exec("BEGIN");
      for (let seq = rows.length; seq < 5000; seq++) {
        const like = seq % 2 ? said : asked;
        const data = { ...JSON.parse(like.data), text: `Message ${seq}: the quick brown fox jumps over the lazy dog.`, time: like.created_at + seq };
        if (data.clientMessageId) data.clientMessageId += "-" + seq;
        add.run(chat, seq, like.run_id, like.role, data.time, JSON.stringify(data));
      }
      // The words are indexed anew by whoever opens it next.
      db.exec("DELETE FROM kv WHERE key = '__messages_fts_v1'; COMMIT");
      db.close();
    },
    reads: async (client, parts) => {
      const chat = parts.chats.find((one) => !one.main);
      return {
        "an early page": (await client.call("link.messages", chat.id, 100, 60)).messages,
        "a middle page": (await client.call("link.messages", chat.id, 2500, 60)).messages,
      };
    },
  },
  {
    name: "a folder as an earlier version left it, one workspace.json",
    strict: true,
    model: answers,
    async run(h) {
      const { id, bot } = await setup(h, "Old");
      await h.turn(id, "Hello.");
      await h.turn(id, "And again.");
      await h.raw("createRoutine", { botId: bot.id, name: "Morning", prompt: "Say good morning.", cadence: { kind: "daily", time: "07:30" }, timezone: "UTC", deliver: { to: "none" } });
      await h.sleep(500);
    },
    // The workspace goes back into the one file, without what later versions added: no turn named on
    // a side chat's messages, no dates on chats, and MCP secrets in the file as they were typed.
    after(root) {
      const data = join(root, "data");
      exportWorkspaceToJson(data);
      for (const suffix of ["", "-wal", "-shm"]) rmSync(join(data, "workspace.db" + suffix), { force: true });
      const file = join(data, "workspace.json");
      const state = JSON.parse(readFileSync(file, "utf8"));
      for (const chat of state.chats) {
        delete chat.createdAt;
        delete chat.completedAt;
        if (!chat.main) for (const message of chat.messages) delete message.runId;
        if (chat.schedules?.length) chat.unread = true;
      }
      state.mcpServers = [
        { name: "old-command", type: "stdio", command: "/usr/bin/true", args: [], env: { API_KEY: "old-secret-one", COUNT: 3 }, enabled: false, bots: "all" },
        { name: "old-web", type: "http", url: "http://127.0.0.1:9/mcp", headers: { "X-Api-Key": "old-secret-two" }, enabled: false, bots: "all" },
      ];
      // A field and a section no version since knows: both are put aside, not lost.
      state.formerThing = { kept: true };
      state.bots[0].access = { all: false, projects: [], rooms: ["r1"] };
      writeFileSync(file, JSON.stringify(state));
    },
  },
  {
    name: "changes still in the -wal file when the app was killed",
    kill: true,
    strict: true,
    model: answers,
    async run(h) {
      const { id, bot } = await setup(h, "Kept");
      await h.turn(id, "Hello.");
      await h.raw("setChatFlags", id, { pinned: true });
      await h.raw("updateBot", bot.id, { instructions: "Changed just before the end." });
      await h.sleep(1500);
    },
    after(root) {
      assert.ok(statSync(join(root, "data", "workspace.db-wal")).size > 0, "there are changes in the -wal file");
    },
  },
];
