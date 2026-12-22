// Channels: a topic with one bot or up to six, its Lead first. What makes one, who answers in it, bots
// that wake each other with an @mention, stopping one message, and team members who start their own.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { phone, startJs, startRust } from "../lib.mjs";
import { memberPhone, scene } from "../team-lib.mjs";

const LOOK = { "\\.look\\.head$": "the first look of a bot is picked by a hash of its random id" };
const TIMES = { ...LOOK, "\\.(durationMs|firstTokenMs)$": "a measured time" };
const contentOf = (message) => (typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join(""));
const isTitle = (text) => text.startsWith("<conversation>") && text.endsWith("Reply with the title.");
/** Which bot is asked, by the instructions a member of a group gets. */
const memberOf = (body) => /You are (\w+) in (?:a persistent channel|a group chat)/.exec(contentOf(body.messages[0]))?.[1];
/** Every bot answers with its next scripted line, and "ok" once it has none left. */
const scripted = (lines) => {
  // Each host has a server of its own, and the lines of one are not the other's.
  const left = new WeakMap();
  return (text, body, asked) => {
    if (isTitle(text)) return "A title";
    if (!left.has(asked)) left.set(asked, structuredClone(lines));
    return left.get(asked)[memberOf(body)]?.shift() ?? "ok";
  };
};
const tries = async (h, list) => {
  for (const [method, ...args] of list) await h.try(method, ...args);
};
const bots = async (h, extra = {}) => {
  const ids = {};
  for (const [name, role] of [["Pip", "Assistant"], ["Scout", "Researcher"], ["Patch", "Engineer"]]) {
    ids[name] = await h.raw("addBot", { name, role, instructions: "You help.", ...extra });
    await h.until(() => h.parts.bots?.some((one) => one.id === ids[name]), "bot " + name);
  }
  return ids;
};
const messagesOf = async (h, id) => (await h.raw("link.messages", id, 1e6, 200)).messages;
const naming = (ids) => (id) => Object.keys(ids).find((name) => ids[name] === id) ?? id;
/** Sends, and waits until no reply comes any more. */
const said = async (h, id, text, options) => {
  const runs = new Set((h.parts.runs ?? []).filter((run) => run.chatId === id).map((run) => run.id));
  await h.raw("send", id, text, ...(options ? [options] : []));
  await h.until(() => h.parts.runs?.some((run) => run.chatId === id && !runs.has(run.id) && run.status !== "Working"), "the turn to end", 60000);
  await h.idle(id);
  return messagesOf(h, id);
};
/** What a model was asked in a member's name: its last message, and the member. */
/** Every tool each member's session was given, in its list or to find on demand: the hosts keep the same record of it. */
const toolsOf = (h, name) => {
  const folder = join(h.host.root, "data/session-prompts");
  const records = readdirSync(folder).filter((file) => file.endsWith(".json")).map((file) => JSON.parse(readFileSync(join(folder, file), "utf8")));
  return Object.fromEntries(records.filter((one) => one.loading).map((one) => [name(one.botId) + " " + (one.chatId ? "in a chat" : ""), Object.keys(one.loading).sort()]).sort());
};
const asked = (h) => h.model.asked.filter(({ last }) => !isTitle(last)).map(({ last, body }) => [memberOf(body), last]);
/** Who was called, and by whom. */
const calls = (h, id, name) => {
  const run = h.parts.runs.find((one) => one.chatId === id);
  return { status: run.status, speakers: run.speakers?.map(name), calls: run.calls?.map((call) => [name(call.botId), call.via, name(call.fromBotId), call.status]) };
};

export default [
  {
    name: "made, changed, refused and left",
    ignore: LOOK,
    async run(h) {
      const ids = await bots(h);
      const hidden = await h.raw("addBot", { name: "Hidden", role: "Helps", instructions: "x" });
      await h.raw("setBotFlags", hidden, { hidden: true });
      const seven = [...Object.values(ids), hidden, "a", "b", "c"];
      await tries(h, [
        ["createTopicChannel", [], "Travel"],
        ["createTopicChannel", seven, "Travel"],
        ["createTopicChannel", [ids.Pip, ids.Pip], "Travel"],
        ["createTopicChannel", [ids.Pip], "  "],
        ["createTopicChannel", [ids.Pip]],
        ["createTopicChannel", [ids.Pip], 5],
        ["createTopicChannel", [ids.Pip], "a".repeat(121)],
        ["createTopicChannel", [ids.Pip], "Travel", "a".repeat(501)],
        ["createTopicChannel", [ids.Pip], "Travel", 5],
        ["createTopicChannel", [ids.Pip, "missing"], "Travel"],
        ["createTopicChannel", [ids.Pip, hidden], "Travel"],
        ["createTopicChannel", ids.Pip, "Travel"],
        ["createTopicChannel", [5], "Travel"],
        ["createTopicChannel"],
      ]);
      await h.sleep(400);
      h.keep("no chat was made", h.parts.chats?.length ?? 0);
      const id = await h.call("createTopicChannel", [ids.Pip], "  Travel  ", "  Weekend plans  ");
      const alone = await h.call("createTopicChannel", [ids.Scout], "Only Scout");
      const group = await h.call("createGroupChat", [ids.Pip, ids.Patch], "Both");
      const project = await h.raw("createProject", { name: "Launch" });
      const projectId = project?.id ?? project;
      await h.part("chats", (list) => list.some((one) => one.id === group));
      await tries(h, [
        ["updateTopicChannel", id, [ids.Pip, "missing"], "New", ""],
        ["updateTopicChannel", id, [hidden], "New", ""],
        ["updateTopicChannel", id, [], "New", ""],
        ["updateTopicChannel", id, [ids.Pip], "", ""],
        ["updateTopicChannel", group, [ids.Pip], "New", ""],
        ["updateTopicChannel", "nobody", [ids.Pip], "New", ""],
        ["updateTopicChannel", id],
        ["renameChat", id, "Another name"],
        ["regenerateChatTitle", id],
        ["setChatProject", id, projectId],
        ["mentionables", id, null],
        ["mentionables", id, ids.Pip],
        ["setChatFlags", id, { pinned: true }],
        ["forkChat", id, 0],
        ["updateTopicChannel", id, [ids.Scout, ids.Pip, ids.Patch], "Bike shop", "Plan our launch"],
      ]);
      await h.part("chats", (list) => list.find((one) => one.id === id)?.title === "Bike shop");
      await h.try("updateTopicChannel", id, [ids.Scout, ids.Patch], "Bike shop", "");
      await h.part("chats", (list) => list.find((one) => one.id === id)?.botIds?.length === 2);
      // A channel goes on with one bot, and goes with its last. A group of two goes with one of them.
      await h.try("deleteBot", ids.Patch);
      await h.part("chats", (list) => !list.some((one) => one.id === group) && list.find((one) => one.id === id)?.botIds?.length === 1);
      await h.try("deleteBot", ids.Scout);
      await h.part("chats", (list) => !list.some((one) => one.id === id || one.id === alone));
    },
  },
  {
    name: "one named member, one clear specialist, or the Lead",
    ignore: TIMES,
    model: scripted({}),
    async run(h) {
      const ids = await bots(h);
      const name = naming(ids);
      const id = await h.raw("createTopicChannel", [ids.Pip, ids.Scout, ids.Patch], "Launch");
      await h.until(() => h.chat(id), "the channel");
      const who = {};
      for (const text of [
        "What next?", "What do local bike shops charge for a tune-up?", "Can you debug this code?", "Research the bug and refactor the code.",
        "@Scout, what about this bug?", "@Patch, then @Scout", "@everyone", "Send it to hello@scout.com", "Ask @ScoutX or @scout",
      ]) {
        const before = (await messagesOf(h, id)).length;
        who[text] = (await said(h, id, text)).slice(before).filter((one) => one.role === "assistant").map((one) => name(one.botId));
      }
      h.keep("who answered", who);
      assert.deepEqual(who["@everyone"], ["Pip", "Scout", "Patch"]);
      h.keep("asked", asked(h));
      h.keep("instructions", h.model.asked.slice(0, 3).map(({ body }) => contentOf(body.messages[0]).split("\n").filter((line) => line.includes("in a persistent channel"))));
    },
  },
  {
    name: "a bot's @mention wakes that bot, which answers back",
    ignore: TIMES,
    model: scripted({ Pip: ["@Scout can you check the price? Not `@Patch`, and not me, @Pip.", "Settled."], Scout: ["It is $40. @Pip your call."] }),
    async run(h) {
      const ids = await bots(h);
      const name = naming(ids);
      const id = await h.raw("createTopicChannel", [ids.Pip, ids.Scout, ids.Patch], "Plans", "Set the prices");
      await h.until(() => h.chat(id), "the channel");
      const messages = await said(h, id, "What should we charge?");
      h.keep("messages", messages);
      assert.deepEqual(messages.filter((one) => one.role === "assistant").map((one) => name(one.botId)), ["Pip", "Scout", "Pip"]);
      const seen = calls(h, id, name);
      h.keep("calls", seen);
      h.keep("asked", asked(h));
      h.keep("chat", h.chat(id));
      h.keep("run", h.parts.runs.find((one) => one.chatId === id));
      const step = await h.raw("childWorkDetail", id, h.parts.runs.find((one) => one.chatId === id).calls?.[0]?.id).catch((error) => error.message);
      h.keep("the first call's detail", step);
    },
  },
  {
    name: "a member that waits already isn't called twice, and a loop ends",
    ignore: TIMES,
    model: scripted({ Pip: ["@Scout you're next.", ...Array(20).fill("@Scout again")], Scout: ["Hello.", ...Array(20).fill("@Pip again")] }),
    async run(h) {
      const ids = await bots(h);
      const name = naming(ids);
      const group = await h.raw("createGroupChat", [ids.Pip, ids.Scout], "Both");
      await h.until(() => h.chat(group), "the group");
      h.keep("both", (await said(h, group, "Hello both")).filter((one) => one.role === "assistant").map((one) => name(one.botId)));
      h.keep("both's calls", calls(h, group, name));
      const before = (await messagesOf(h, group)).length;
      const loop = (await said(h, group, "@Pip start")).slice(before).filter((one) => one.role === "assistant").map((one) => name(one.botId));
      h.keep("loop", loop);
      assert.equal(loop.length, 12);
      h.keep("loop's calls", calls(h, group, name));
    },
  },
  {
    name: "a busy channel takes no edits, and waiting messages go to their own bots",
    ignore: TIMES,
    model: (text) => (text.includes("Start now.") && !text.includes("research this") && !text.includes("check the code") ? { text: "I am on it now.", pace: 400 } : "Done."),
    async run(h) {
      const ids = await bots(h);
      const name = naming(ids);
      const id = await h.raw("createTopicChannel", [ids.Pip, ids.Scout, ids.Patch], "Plans");
      await h.until(() => h.chat(id), "the channel");
      await h.raw("send", id, "Start now.");
      await h.until(() => h.parts.live?.streams?.[id], "the reply to begin", 30000);
      await h.try("updateTopicChannel", id, [ids.Scout], "New", "");
      await h.raw("send", id, "@Scout research this", { delivery: "queue" });
      await h.raw("send", id, "@Patch check the code", { delivery: "queue" });
      await h.until(async () => (await messagesOf(h, id)).filter((one) => one.role === "assistant").length === 3, "three replies", 60000);
      await h.idle(id);
      const messages = await messagesOf(h, id);
      h.keep("messages", messages.map((one) => [one.role, name(one.botId), one.text]));
      assert.deepEqual(messages.filter((one) => one.role === "assistant").map((one) => name(one.botId)), ["Pip", "Scout", "Patch"]);
      await h.try("updateTopicChannel", id, [ids.Scout], "New", "");
      h.keep("asked", asked(h));
    },
  },
  {
    name: "Stop ends one message, waiting or at work, and no other",
    ignore: TIMES,
    model: (text) => (isTitle(text) ? "A title" : text.includes("quickly") ? "Done." : { text: "This takes a while to say.", pace: 1500 }),
    async run(h) {
      const ids = await bots(h);
      const made = await h.raw("createChat", ids.Pip);
      const chat = made?.id ?? made;
      await h.until(() => h.chat(chat), "the chat");
      await h.raw("send", chat, "First", { clientMessageId: "one" });
      await h.raw("send", chat, "Second", { clientMessageId: "two", delivery: "queue" });
      await h.until(() => h.parts.live?.queued?.[chat]?.length === 1, "the waiting message", 30000);
      await tries(h, [
        ["stop", chat, { clientMessageId: "nobody" }],
        ["stop", chat, { clientMessageId: "" }],
        ["stop", chat, {}],
        ["stop", chat, { clientMessageId: 5 }],
        ["stop", chat, { clientMessageId: "two" }],
        ["stop", chat, { clientMessageId: "two" }],
      ]);
      await h.until(() => !h.parts.live?.queued?.[chat]?.length, "no waiting message", 30000);
      await h.until(() => h.parts.live?.streams?.[chat], "the reply to begin", 30000);
      await h.try("stop", chat, { clientMessageId: "one" });
      await h.until(() => h.parts.runs?.some((run) => run.chatId === chat && run.status === "Stopped"), "the stopped run", 30000);
      await h.idle(chat);
      await h.try("stop", chat, { clientMessageId: "one" });
      const messages = await said(h, chat, "Now quickly", { clientMessageId: "three" });
      h.keep("messages", messages.map((one) => [one.role, one.role === "user" ? one.text : one.text === "Done."]));
      await h.try("stop", chat, { clientMessageId: "three" });
      await h.try("stop", "nobody", { clientMessageId: "three" });
      h.keep("runs", h.parts.runs.filter((run) => run.chatId === chat).map((run) => run.status));
    },
  },
  {
    name: "a restart in the middle of a chain goes on with the woken bot's second turn",
    ignore: TIMES,
    model: scripted({ Pip: ["@Scout check this.", { text: "This one is cut off by the end of the app.", pace: 600000 }, "Thanks."], Scout: ["@Pip done."] }),
    async run(h) {
      const ids = await bots(h);
      const name = naming(ids);
      const id = await h.raw("createTopicChannel", [ids.Pip, ids.Scout], "Plans");
      await h.until(() => h.chat(id), "the channel");
      await h.raw("send", id, "Go");
      await h.until(() => asked(h).length === 3, "the third turn", 60000);
      await h.sleep(1500);
      h.keep("tools", toolsOf(h, name));
      await h.host.kill();
      const again = await (h.host.kind === "js" ? startJs : startRust)({ env: h.host.asked, folder: h.host.root });
      try {
        const next = await phone(again, undefined, h.pairing);
        try {
          await next.until(() => next.parts.runs?.some((run) => run.chatId === id && run.status === "Completed"), "the turn to end", 60000);
          const messages = (await next.client.call("link.messages", id, 1e6, 200)).messages;
          h.keep("messages", messages.map((one) => [one.role, name(one.botId), one.text]));
          h.keep("runs", next.parts.runs.filter((run) => run.chatId === id).map((run) => ({ status: run.status, speakers: run.speakers?.map(name), calls: run.calls?.map((call) => [name(call.botId), name(call.fromBotId), call.status]) })));
          h.keep("asked", asked(h));
          assert.deepEqual(messages.filter((one) => one.role === "assistant").map((one) => name(one.botId)), ["Pip", "Scout", "Pip"]);
          assert.equal(messages.at(-1).text, "Thanks.");
        } finally {
          next.client.stop();
        }
      } finally {
        await again.stop();
      }
    },
  },
  {
    name: "team members start their own group chats and channels",
    ignore: TIMES,
    model: scripted({}),
    run: scene(async (h) => {
      const ids = await bots(h);
      const secret = await h.raw("addBot", { name: "Secret", role: "Helps", instructions: "x" });
      const perms = { agents: ["view", "chat"], today: ["view"], skills: ["read"], mcp: ["view"], plugins: ["view"], settings: [] };
      const chats = ["view", "create", "invite", "control", "manage", "delete", "export", "upload"];
      await h.call("link.team.saveRole", { id: "r_7A8B9C0D1E", name: "Few bots", perms: { ...perms, chats }, bots: [ids.Pip, ids.Scout] });
      await h.call("link.team.saveGroup", { id: "g_few", name: "Few", roleId: "r_7A8B9C0D1E" });
      await h.call("link.team.saveRole", { id: "r_AB12CD34EF", name: "Isolated", perms: { ...perms, chats: ["view", "create"] }, bots: "all", isolated: true });
      await h.call("link.team.saveGroup", { id: "g_isolated", name: "Isolated", roleId: "r_AB12CD34EF" });
      const mine = await h.raw("createTopicChannel", [ids.Pip], "The owner's");
      const invite = await h.call("link.team.createInvite", { maxUses: 5 });
      h.known["<code>"] = invite.code;
      const few = await memberPhone(h, invite, "Few", { group: "g_few" });
      const guest = await memberPhone(h, invite, "Guest", { group: "g_everyone" });
      const alone = await memberPhone(h, invite, "Alone", { group: "g_isolated" });
      const tried = async (phone, list) => {
        for (const [method, ...args] of list) await phone.try(method, ...args);
      };
      const group = await few.try("createGroupChat", [ids.Pip, ids.Scout], "Few's group");
      const channel = await few.try("createTopicChannel", [ids.Scout, ids.Pip], "Few's channel", "Ours");
      await tried(few, [
        ["createGroupChat", [ids.Pip, secret], "Not mine"],
        ["createTopicChannel", [ids.Pip, secret], "Not mine"],
        ["createTopicChannel", [ids.Pip, "nobody"], "Not mine"],
        ["createTopicChannel", [], "Nobody"],
        ["updateTopicChannel", mine, [ids.Scout], "Taken", ""],
        ["updateTopicChannel", channel, [ids.Scout, secret], "Few's", ""],
        ["updateTopicChannel", channel, [ids.Pip], "Few's own", "Changed"],
      ]);
      for (const [phone, list] of [
        [guest, [["createGroupChat", [ids.Pip, ids.Scout], "Guest's"], ["createTopicChannel", [ids.Pip], "Guest's"], ["updateTopicChannel", channel, [ids.Pip], "Guest's", ""]]],
        [alone, [["createGroupChat", [ids.Pip, ids.Scout], "Alone's"], ["createTopicChannel", [ids.Pip], "Alone's"]]],
      ]) await tried(phone, list);
      await few.until(() => few.parts.chats?.find((one) => one.id === channel)?.title === "Few's own", "the changed channel");
      h.keep("few's chats", few.parts.chats);
      const members = Object.fromEntries((await h.raw("link.team.get")).members.map((member) => [member.name, member.id]));
      await tries(h, [
        ["link.team.inviteToChat", mine, members.Few],
        ["link.team.inviteToChat", mine, members.Alone],
        ["link.team.inviteToChat", channel, members.Alone],
        // Whoever changes it, a channel holds only bots its creator may use.
        ["updateTopicChannel", channel, [ids.Pip, secret], "Few's own", ""],
        ["updateTopicChannel", channel, [ids.Pip, ids.Scout], "Few's own", ""],
      ]);
      await h.sleep(500);
      h.keep("chats", h.parts.chats);
      await few.raw("send", group, "@everyone hello");
      await few.until(async () => (await few.raw("link.messages", group, 1e6, 200)).messages.filter((one) => one.role === "assistant").length === 2, "two replies", 60000);
      h.keep("asked", asked(h));
    }),
  },
];
