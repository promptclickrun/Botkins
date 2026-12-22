// Bots, chats and messages: made, changed, copied, ordered, flagged and removed.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { renderGeneratedFace } from "../../../../desktop/desktop/avatar-studio.mjs";
import { downloadedFaces } from "../../../../desktop/desktop/downloaded-faces.mjs";
import { resultOf } from "../model.mjs";
import { memberPhone, own, scene } from "../team-lib.mjs";

const bots = (h) => h.parts.bots;
const botNamed = (h, name) => h.until(() => bots(h)?.find((one) => one.name === name), "the bot " + name);
const make = async (h, name, extra = {}) => {
  const id = await h.raw("addBot", { name, role: "Helps", instructions: "You help.", ...extra });
  await h.until(() => bots(h)?.some((one) => one.id === id), "bot " + name);
  return id;
};
const chatOf = async (h, botId, title) => {
  const id = await h.raw("createChat", botId);
  await h.until(() => h.chat(id), "the new chat");
  if (title) await h.raw("renameChat", id, title);
  return id;
};
/** Sends and waits until the reply is there: `h.turn` can return before it, when the model was busy with a title. */
const answered = async (h, chat, text, options) => {
  const before = (await h.raw("link.messages", chat, 1e6, 200)).messages.length;
  await h.raw("send", chat, text, ...(options ? [options] : []));
  await h.until(async () => {
    const said = (await h.raw("link.messages", chat, 1e6, 200)).messages.slice(before);
    return said.some((one) => one.role === "assistant" && !one.interim);
  }, "the reply to " + text, 30000);
  await h.idle(chat);
  return (await h.raw("link.messages", chat, 1e6, 200)).messages;
};
/** Keeps what the phone holds once the parts have had time to arrive. */
const seen = async (h, label, pick = (parts) => parts) => {
  await h.sleep(500);
  h.keep(label, pick(h.parts));
};
/** Calls that may be refused, one after the other. */
const tries = async (h, list) => {
  for (const [method, ...args] of list) await h.try(method, ...args);
};

/** A plain square picture as a data URL. */
const picture = (size) => {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const rows = deflateSync(Buffer.alloc(size * (size * 3 + 1)));
  const file = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", rows), chunk("IEND", Buffer.alloc(0))]);
  return "data:image/png;base64," + file.toString("base64");
};

/**
 * The downloaded faces are calls of the computer's own window. The JavaScript ones live in the desktop app, which the test
 * host isn't: its module is used on the JavaScript host's folder. Only calls that fetch nothing are made.
 */
const face = async (h, method, ...args) => {
  let said;
  try {
    let value;
    if (h.host.kind === "js") {
      const faces = downloadedFaces(join(h.host.root, "data"));
      const calls = { installedFaces: faces.installed, installFace: faces.install, ensureFaces: faces.ensure, removeFace: faces.remove, purgeFaces: faces.purge, renderGeneratedFace };
      value = await calls[method](...args);
    } else value = await h.host.call(method, args);
    said = { ok: value ?? null };
  } catch (error) {
    said = { error: error?.message ?? String(error) };
  }
  h.keep("window " + method, said);
};

/** The files a host keeps for bots and uploads, with each id given the name the test knows it by. */
const kept = (h, names) => {
  const list = (folder) =>
    !existsSync(folder) ? [] : readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? list(join(folder, entry.name)) : [join(folder, entry.name)]));
  return ["files", "uploads", "hill-climber"]
    .flatMap((top) => list(join(h.host.root, "data", top)))
    .map((file) => Object.entries(names).reduce((out, [id, name]) => out.replaceAll(id, name), file.slice(h.host.root.length + 1)))
    .sort();
};

// A bot's look is picked from its id, which each host makes up for itself.
const LOOK = { "\\.look\\.head$": "the first look of a bot is picked by a hash of its random id" };

export default [
  {
    name: "bots: made, changed, flagged",
    ignore: LOOK,
    async run(h) {
      const ada = await h.call("addBot", { name: "Ada", role: "Answers questions", instructions: "You answer questions.", color: "blue", summary: " About Ada " });
      await h.part("bots", (list) => list.length === 1);
      const bea = await h.call("addBot", { name: "Bea", role: "Codes", instructions: "You code.", face: "coding", bubbleColor: "#AABBCC" });
      await h.call("addBot", { name: "Cy", role: "Searches", instructions: "x", face: "weird", starter: "nope" });
      await h.part("bots", (list) => list.length === 3);
      await tries(h, [
        ["addBot", { name: "", role: "r", instructions: "i" }],
        ["addBot", { name: "x".repeat(49), role: "r", instructions: "i" }],
        ["addBot", { name: "n", role: "r".repeat(91), instructions: "i" }],
        ["addBot", { name: "n", role: "r", instructions: "i".repeat(30001) }],
        ["addBot", { name: "n", role: "r", instructions: "i", summary: "s".repeat(241) }],
        ["addBot", { name: "n", role: "r", instructions: "i", bubbleColor: "red" }],
        ["addBot", { name: "n", role: "r", instructions: "i", voice: 5 }],
        ["addBot", { name: "n", role: "r", instructions: "i", agent: "nothing:here" }],
        ["addBot", { name: 5, role: "r", instructions: "i" }],
        ["addBot", { name: "n", role: "r", instructions: "i", look: "x" }],
        ["updateBot", ada, { name: "Ada Lovelace", role: "Maths", summary: "Short", bubbleColor: "#112233", clarificationInstructions: "Ask first" }],
        ["updateBot", ada, { bubbleColor: null, summary: "" }],
        ["updateBot", ada, { name: "" }],
        ["updateBot", ada, { summary: 7 }],
        ["updateBot", ada, { bubbleColor: "blue" }],
        ["updateBot", "nobody", { name: "x" }],
        ["updateBot", ada, { look: { hair: "x" } }],
        ["updateBot", ada, { voice: null }],
        ["updateBot", ada, {}],
      ]);
      await seen(h, "bots", (parts) => parts.bots);
      await tries(h, [
        ["setBotFlags", bea, { pinned: true }],
        ["setBotFlags", bea, { hidden: true, teamwork: false }],
        ["setBotFlags", bea, { pinned: "yes" }],
        ["setBotFlags", bea, { color: "red" }],
        ["setBotFlags", bea, { sectionId: "none" }],
        ["setBotFlags", ada, { hidden: true }],
        ["setBotFlags", "nobody", { pinned: true }],
        ["setBotFlags", bea, null],
      ]);
      const section = await h.call("addSection", "Work");
      await tries(h, [["setBotFlags", bea, { sectionId: section }], ["setBotFlags", bea, { sectionId: null }], ["setBotFlags", bea, { sectionId: section }]]);
      await seen(h, "bots after flags", (parts) => parts.bots);
      await tries(h, [["makePrimary", bea], ["makePrimary", "nobody"]]);
      await seen(h, "bots after primary", (parts) => parts.bots.map((one) => [one.id, one.hidden, one.pinned]));
      const ids = bots(h).map((one) => one.id);
      await tries(h, [
        ["reorderBots", [...ids].reverse()],
        ["reorderBots", ids.slice(1)],
        ["reorderBots", [ids[0], ids[0], ids[1]]],
        ["reorderBots", "x"],
        ["reorderBots", [...ids.slice(1), "nobody"]],
      ]);
      await seen(h, "bot order", (parts) => parts.bots.map((one) => one.id));
      await seen(h, "chats", (parts) => parts.chats);
      await seen(h, "sections", (parts) => parts.sections);
      const copy = await h.call("duplicateBot", ada);
      await h.part("bots", (list) => list.some((one) => one.id === copy));
      await tries(h, [["duplicateBot", "nobody"]]);
      await seen(h, "copy", (parts) => parts.bots.find((one) => one.id === copy));
      await seen(h, "order after copy", (parts) => parts.bots.map((one) => one.id));
      await tries(h, [["deleteBot", copy], ["deleteBot", copy], ["deleteBot", "nobody"]]);
      await seen(h, "bots at the end", (parts) => parts.bots);
      await seen(h, "chats at the end", (parts) => parts.chats);
    },
  },

  {
    name: "bots: access, profile, tools, voice, personalities",
    ignore: {
      ...LOOK,
      "families\\[34\\]\\.tools\\[[01]\\]\\.(description|shortDescription)$": "the last family is Updates: the JavaScript test host has no desktop updater and words its two tools for a host without one",
    },
    async run(h) {
      const ada = await make(h, "Ada");
      const bea = await make(h, "Bea");
      await h.part("bots", (list) => list.length === 2);
      await tries(h, [
        ["setBotAccess", ada, { projects: "all" }],
        ["setBotAccess", ada, null],
        ["setBotAccess", ada, "everything"],
        ["setBotAccess", ada, { projects: ["nope"] }],
        ["setBotAccess", "nobody", {}],
        ["setBotContinuityShare", ada, "on"],
        ["setBotContinuityShare", ada, "off"],
        ["setBotContinuityShare", ada, true],
        ["setBotContinuityShare", ada, "default"],
        ["setBotContinuityShare", ada, "maybe"],
        ["setBotContinuityShare", ada, null],
        ["setBotContinuityShare", "nobody", "on"],
        ["setBotIntegrations", ada, { skillsOff: ["a", "b", "a"] }],
        ["setBotIntegrations", ada, { skillsOff: [""] }],
        ["setBotIntegrations", ada, { skillsOff: "x" }],
        ["setBotIntegrations", ada, { mcpOff: ["nothing"] }],
        ["setBotIntegrations", ada, { mcpExposure: null }],
        ["setBotIntegrations", ada, { mcpExposure: { nothing: "always" } }],
        ["setBotIntegrations", ada, { mcpExposure: [] }],
        ["setBotIntegrations", ada, null],
        ["setBotIntegrations", "nobody", {}],
        ["botProfile", ada],
        ["botProfile", "nobody"],
        ["setBotProfile", ada, "USER.md", "", "Likes tea."],
        ["setBotProfile", ada, "USER.md", "", "Again."],
        ["setBotProfile", ada, "USER.md", "Likes tea.", "Likes coffee."],
        ["setBotProfile", ada, "OTHER.md", "", "x"],
        ["setBotProfile", ada, "TOOLS.md", "", 5],
        ["setBotProfile", ada, "AGENTS.md", "", "Be brief."],
        ["setBotProfile", "nobody", "USER.md", "", "x"],
        ["botProfile", ada],
        ["botTools", ada],
        ["botTools", "nobody"],
        ["setBotToolPolicy", ada, "bash", "off"],
        ["setBotToolPolicy", ada, "bash", "sometimes"],
        ["setBotToolPolicy", ada, "", "off"],
        ["setBotToolPolicy", ada, "nothing-here", "off"],
        ["setBotToolPolicy", ada, "bash", "default"],
        ["setBotToolPolicy", ada, "web", "deferred", { scope: "family" }],
        ["setBotToolPolicy", ada, "web", "always", { scope: "tool" }],
        ["setBotToolPolicy", ada, "web", null, { scope: "family" }],
        ["setBotToolPolicy", "nobody", "bash", "off"],
        ["reloadBotTools", ada],
        ["reloadBotTools", "nobody"],
        ["botVoiceContext", ada],
        ["botVoiceContext", "nobody"],
        ["rebuildBotVoiceContext", ada],
        ["rebuildBotVoiceContext", "nobody"],
        ["personalities", ada],
        ["personalities", null],
        ["personalities", "nobody"],
        ["setPersonality", ada, { op: "save", name: "Calm", text: "Speak calmly." }],
        ["setPersonality", ada, { op: "save", name: "calm", text: "Again." }],
        ["setPersonality", ada, { op: "save", name: "", text: "x" }],
        ["setPersonality", ada, { op: "save", name: "Two\nlines", text: "x" }],
        ["setPersonality", ada, { op: "save", name: "Blank", text: "  " }],
        ["setPersonality", ada, { op: "other" }],
        ["setPersonality", ada, null],
        ["setPersonality", ada, { op: "install", token: "nothing" }],
        ["setPersonality", ada, { op: "assign", id: "nope", revision: "x" }],
        ["setPersonality", "nobody", { op: "clear", previous: "" }],
        ["market.personalityPreview", ada, "nothing"],
        ["market.templatePreview", "nothing"],
        ["market.templateInstall", "nothing"],
        // Only the app's own templates: any other marketplace is read from GitHub.
        ["agents.browse", { marketplace: "botkins-app" }],
        ["agents.browse", { marketplace: "botkins-app", query: "money" }],
        ["agents.browse", { marketplace: "botkins-app", category: "nothing" }],
        ["agents.browse", { query: "x".repeat(201) }],
        ["agents.browse", { category: 5 }],
        ["agents.template", "nothing@botkins-app", 2],
        ["agents.template", "nothing", "1"],
      ]);
      const saved = (await h.raw("personalities", ada)).items[0];
      await tries(h, [
        ["setPersonality", ada, { op: "assign", id: saved.id, revision: saved.revision, previous: "x" }],
        ["setPersonality", ada, { op: "assign", id: saved.id, revision: saved.revision, previous: "" }],
        ["setPersonality", bea, { op: "assign", id: saved.id, revision: saved.revision, previous: "" }],
        ["personalities", ada],
        ["setPersonality", ada, { op: "save", id: saved.id, revision: saved.revision, name: "Calmer", text: "Speak very calmly." }],
        ["setPersonality", ada, { op: "remove", id: saved.id, revision: "old" }],
        ["setPersonality", ada, { op: "clear", previous: "Speak calmly." }],
        ["personalities", ada],
        ["setBotProfile", ada, "PERSONALITY.md", "", "Mine."],
        ["setPersonality", ada, { op: "assign", id: (await h.raw("personalities", ada)).items[0].id, revision: (await h.raw("personalities", ada)).items[0].revision, previous: "Mine." }],
        ["personalities", ada],
      ]);
      await seen(h, "bots", (parts) => parts.bots);
    },
  },
  {
    name: "bots: look, templates, importable",
    ignore: LOOK,
    async run(h) {
      const ada = await make(h, "Ada", { instructions: "Be Ada.", summary: "About" });
      await tries(h, [
        ["setLook", ada, { head: "pip", palette: "original" }],
        ["setLook", ada, { head: "nothing", palette: "original" }],
        ["setLook", ada, null],
        ["setLook", ada, "pip"],
        ["setLook", "nobody", { head: "pip" }],
        ["saveTemplate", ada, "My template"],
        ["saveTemplate", ada, "My template"],
        ["saveTemplate", ada, ""],
        ["saveTemplate", ada, "x".repeat(200)],
        ["saveTemplate", "nobody", "x"],
      ]);
      await h.part("templates");
      const template = (h.parts.templates ?? [])[0];
      await seen(h, "templates", (parts) => parts.templates);
      if (template) {
        await tries(h, [
          ["renameTemplate", template.id, "Renamed"],
          ["renameTemplate", template.id, "Renamed"],
          ["renameTemplate", template.id, ""],
          ["renameTemplate", "nothing", "x"],
          ["exportTemplateText", { templateId: template.id }],
          ["exportTemplateText", { botId: ada }],
          ["exportTemplateText", {}],
          ["exportTemplateText", { botId: "nobody" }],
          ["exportTemplateText", { templateId: "nothing" }],
        ]);
        const file = await h.raw("exportTemplateText", { templateId: template.id });
        await tries(h, [
          ["importTemplateText", file],
          ["importTemplateText", { name: "x.json", text: "not json" }],
          ["importTemplateText", { name: "x.json", text: "{}" }],
          ["importTemplateText", {}],
          ["importTemplateText", null],
          ["importTemplateText", { name: "x.json", text: JSON.stringify({ type: "botkins-bot-template", version: 1 }) }],
          ["deleteTemplate", template.id],
          ["deleteTemplate", template.id],
        ]);
      }
      await tries(h, [["importableAgents"], ["importAgents", []], ["importAgents", ["nope:nothing"]], ["importAgents", "x"], ["importAgents", [5]], ["exportTemplate", { botId: ada }], ["importTemplate"]]);
      await seen(h, "templates after", (parts) => parts.templates);
      await seen(h, "bots", (parts) => parts.bots);
    },
  },

  {
    name: "chats: made, named, flagged, grouped, deleted",
    ignore: LOOK,
    async run(h) {
      const ada = await make(h, "Ada");
      const bea = await make(h, "Bea");
      const cy = await make(h, "Cy");
      await h.part("bots", (list) => list.length === 3);
      const one = await h.call("createChat", ada);
      await tries(h, [["createChat", "nobody"], ["createChat", 5], ["createChat"]]);
      const main = await h.call("mainChat", ada);
      await h.try("mainChat", ada);
      await h.try("mainChat", "nobody");
      await seen(h, "chats", (parts) => parts.chats);
      await tries(h, [
        ["renameChat", main, "New name"],
        ["renameChat", one, "  Hello  "],
        ["renameChat", one, ""],
        ["renameChat", one, "x".repeat(121)],
        ["renameChat", one, "x".repeat(120)],
        ["renameChat", one, 5],
        ["renameChat", "nobody", "x"],
        ["setChatFlags", one, { pinned: true }],
        ["setChatFlags", one, { archived: true, unread: true }],
        ["setChatFlags", one, { pinned: "yes" }],
        ["setChatFlags", one, { starred: true }],
        ["setChatFlags", one, null],
        ["setChatFlags", "nobody", { pinned: true }],
        ["setChatFlags", main, { archived: true }],
        ["setChatFlags", one, { archived: false }],
        ["markChatsRead", [one]],
        ["markChatsRead", []],
        ["markChatsRead", "x"],
        ["markChatsRead", [""]],
        ["markChatsRead", [5]],
        ["markChatsRead", ["x".repeat(201)]],
        ["markChatsRead", ["nobody", one]],
      ]);
      await seen(h, "chats after flags", (parts) => parts.chats);
      const group = await h.call("createGroupChat", [ada, bea], "  Team  ");
      const plain = await h.call("createGroupChat", [bea, cy]);
      await tries(h, [
        ["createGroupChat", [ada]],
        ["createGroupChat", []],
        ["createGroupChat", [ada, ada]],
        ["createGroupChat", [ada, "nobody"]],
        ["createGroupChat", "x"],
        ["createGroupChat", null],
        ["createGroupChat", [ada, bea, cy, ada]],
        ["createGroupChat", [ada, bea], "x".repeat(130)],
        ["createGroupChat", [ada, bea], ""],
        ["createGroupChat", [ada, bea], 5],
        ["createGroupChat", [ada, bea, cy, "a", "b", "c", "d"]],
        ["renameChat", group, "Renamed group"],
        ["forkChat", group, 0],
        ["forkChat", one, 0],
        ["forkChat", one, "x"],
        ["forkChat", "nobody", 0],
        ["changeMainFork", main, "clear"],
        ["changeMainFork", main, "show"],
        ["changeMainFork", main, "clear", null, "wrong"],
        ["changeMainFork", one, "clear"],
        ["changeMainFork", main, "reset"],
        ["changeMainFork", main, "nothing"],
        ["changeMainFork", "nobody", "clear"],
        ["setChatFolder", one, "/tmp"],
        ["setChatFolder", "nobody", null],
        ["setChatProject", one, "nothing"],
        ["setChatProject", one, null],
        ["setChatProject", "nobody", null],
        ["mentionables", one, ada],
        ["mentionables", group, null],
        ["mentionables", "nobody", ada],
      ]);
      await seen(h, "chats after groups", (parts) => parts.chats);
      await tries(h, [["deleteBot", cy]]);
      await seen(h, "chats after a bot went", (parts) => parts.chats);
      await tries(h, [["deleteChat", one], ["deleteChat", one], ["deleteChat", "nobody"], ["deleteChat", main], ["deleteChat", group], ["deleteBot", bea]]);
      await seen(h, "chats at the end", (parts) => parts.chats);
      await seen(h, "bots", (parts) => parts.bots);
    },
  },
  {
    name: "chats: sections, pins, typing, exports",
    ignore: { ...LOOK, "\\.durationMs$": "a measured time: how long the turn took" },
    model: (text) => (/title/i.test(text) ? "A greeting" : "Hello there."),
    async run(h) {
      const ada = await make(h, "Ada");
      const chat = await chatOf(h, ada, "First");
      const other = await chatOf(h, ada, "Second");
      const messages = await h.turn(chat, "Hi!");
      h.keep("messages", messages);
      const section = await h.call("link.chats.addSection", "Work");
      await tries(h, [
        ["link.chats.addSection", "work"],
        ["link.chats.addSection", ""],
        ["link.chats.addSection", "x".repeat(200)],
        ["link.chats.addSection", 5],
        ["link.chats.addSection", "Filtered", { keywords: ["A", "a", "b"], botIds: [ada] }],
        ["link.chats.addSection", "Bad", { keywords: "x" }],
        ["link.chats.addSection", "Bad2", []],
        ["link.chats.addSection", "Bad3", { botIds: [""] }],
        ["link.chats.addSection", "With chat", undefined, other],
        ["link.chats.addSection", "No chat", undefined, "nobody"],
        ["link.chats.renameSection", section, "Work 2"],
        ["link.chats.renameSection", section, "work 2"],
        ["link.chats.renameSection", "nothing", "x"],
        ["link.chats.renameSection", section, ""],
        ["link.chats.renameSection", section, "Work 3", { keywords: ["w"] }],
        ["link.chats.setSection", chat, section],
        ["link.chats.setSection", chat, "nothing"],
        ["link.chats.setSection", "nobody", section],
        ["link.chats.setSection", chat, null],
        ["link.chats.setSection", chat, section],
      ]);
      await seen(h, "sections", (parts) => [parts.chatSections, parts.chats.map((one) => [one.id, one.section, one.sections])]);
      const held = await h.raw("link.chats.addSection", "Another");
      await tries(h, [
        ["link.chats.orderSections", [held, section]],
        ["link.chats.orderSections", "x"],
        ["link.chats.orderSections", [5, "nothing"]],
        ["link.chats.deleteSection", "nothing"],
        ["link.chats.deleteSection", held],
        ["link.chats.deleteSection", held],
        ["link.chats.setMessagePin", chat, 0, true],
        ["link.chats.setMessagePin", chat, 0, true],
        ["link.chats.setMessagePin", chat, 1, true, 1],
        ["link.chats.setMessagePin", chat, 99, true],
        ["link.chats.setMessagePin", chat, -1, true],
        ["link.chats.setMessagePin", chat, 0, "yes"],
        ["link.chats.setMessagePin", chat, 0, true, null, ""],
        ["link.chats.setMessagePin", chat, 0, true, null, "fork-x"],
        ["link.chats.setMessagePin", "nobody", 0, true],
        ["link.chats.setMessagePin", chat, 1, false],
        ["link.chats.setMessagePin", chat, 1, false],
        ["link.chat.typing", chat, true],
        ["link.chat.typing", chat, false],
        ["link.chat.typing", "nobody", true],
        ["link.chat.typing", 5, true],
      ]);
      await seen(h, "pins", (parts) => [parts.chats.map((one) => [one.id, one.messagePins]), parts.typing]);
      const answers = [];
      await tries(h, [
        ["exportChatText", chat],
        ["exportChatText", chat, { format: "markdown" }],
        ["exportChatText", chat, { format: "csv" }],
        ["exportChatText", chat, { format: "text" }],
        ["exportChatText", chat, { format: "html" }],
        ["exportChatText", chat, null],
        ["exportChatText", "nobody"],
        ["exportChatHere", chat],
        ["exportChatHere", chat, { format: "csv" }],
        ["exportChatHere", chat, { format: "markdown", includeActivity: true }],
        ["exportChatHere", "nobody"],
        ["copyReply", chat],
        ["copyReply", other],
        ["copyReply", "nobody"],
        ["chatUsage", chat],
        ["chatUsage", "nobody"],
        ["chatCache", chat],
        ["chatCache", "nobody"],
        ["stepDetail", chat, "nothing", "nothing"],
        ["childWorkDetail", chat, "nothing"],
        ["warmChat", chat],
        ["warmChat", "nobody"],
      ]);
      void answers;
      await tries(h, [
        ["link.chats.deleteSection", section],
        ["deleteChat", chat],
      ]);
      await seen(h, "sections at the end", (parts) => [parts.chatSections, parts.chats.map((one) => [one.id, one.section, one.messagePins])]);
    },
  },

  {
    name: "messages: sent with options, refused, copied, reacted",
    ignore: { ...LOOK, "\\.firstTokenMs$": "a measured time: how long the first word took", "\\.context\\.(system|tools)$": "estimates of the prompt and the tools offered: the turn's, which another comparison covers" },
    model: (text) => (/title/i.test(text) ? "A greeting" : "Hello there. You said: " + text.slice(0, 40)),
    async run(h) {
      const ada = await make(h, "Ada");
      const bea = await make(h, "Bea");
      const chat = await chatOf(h, ada);
      const group = await h.call("createGroupChat", [ada, bea], "Both");
      await h.try("copyReply", chat);
      h.keep("first", await answered(h, chat, "Hi!", { clientMessageId: "cm-1" }));
      h.keep("quoted", await answered(h, chat, "About that", { quote: "  Something said before  ", promptTags: ["a", "b"], clientMessageId: "cm-2", tz: "Europe/Berlin" }));
      for (const [method, ...args] of [
        ["send", chat, 5],
        ["send", chat],
        ["send", chat, ""],
        ["send", chat, "   "],
        ["send", "nobody", "Hello"],
        ["send", chat, "x".repeat(32001)],
        ["send", chat, "Hi", { attachments: [{ path: "/nonexistent/file.txt", name: "file.txt" }] }],
        ["send", chat, "Hi", { attachments: "x" }],
        ["send", chat, "Hi", { mentions: "x" }],
        ["send", chat, "Hi", { mentions: Array.from({ length: 13 }, (_, n) => ({ kind: "project", id: "p" + n })) }],
        ["send", chat, "Hi", { mentions: [{ kind: "project", id: "nothing" }] }],
        ["send", chat, "Hi", { from: { kind: "agent", id: "x", name: "X" }, author: { name: "Y" } }],
        ["send", chat, "Hi", { from: { kind: "agent", id: "nothing", name: "Nothing" } }],
        ["send", group, "Hi", { attachments: [{ path: "/nonexistent/file.txt", name: "file.txt" }] }],
        ["compact", "nobody"],
        ["retry", "nothing"],
        ["unqueue", chat, "nothing"],
        ["sendNow", chat, "nothing"],
        ["stop", chat],
        ["stop", "nobody"],
        ["stopHelper", chat, "nothing"],
        ["sideQuestion", chat, ""],
        ["sideQuestion", "nobody", "x"],
        ["changeChatGoal", chat, null],
        ["changeChatGoal", chat, { text: "" }],
        ["changeChatGoal", "nobody", { action: "clear" }],
        ["messageWorker", chat, "nothing", "Hello"],
        ["respond", "nothing", { action: "cancel" }],
        ["respond", "nothing", { action: "answer", answer: "x" }],
      ]) {
        await h.try(method, ...args);
        // A message that was taken starts or steers a turn: the next one waits for its end.
        if (method === "send" && h.chat(args[0])) {
          await h.sleep(600);
          await h.idle(args[0]);
        }
      }
      // Without an answer the JavaScript fails on its own code, in the engine's words: only that it is refused counts.
      h.keep("respond without an answer is refused", await h.raw("respond", "nothing").then(() => false, () => true));
      const messages = (await h.raw("link.messages", chat, 1e6, 200)).messages;
      h.keep("kept", messages);
      const last = messages.length - 1;
      const time = messages[last].time;
      await tries(h, [
        ["reactToMessage", chat, last, time, "👍", "w1"],
        ["reactToMessage", chat, last, time, "👍", "w1"],
        ["reactToMessage", chat, last, time, "👍", "w2"],
        ["reactToMessage", chat, last, time, "", "w3"],
        ["reactToMessage", chat, last, time, "nope", "w4"],
        ["reactToMessage", chat, last, time + 1, "👍", "w5"],
        ["reactToMessage", chat, 99, time, "👍", "w6"],
        ["reactToMessage", chat, -1, time, "👍", "w7"],
        ["reactToMessage", chat, 0, undefined, "❤️", "w8"],
        ["reactToMessage", "nobody", 0, time, "👍", "w9"],
        ["reactToMessage", chat, last, time, "🎉"],
        ["reactToMessage", chat, last, time, "👍", "w10"],
        ["copyReply", chat],
        ["forkChat", chat, 1],
        ["forkChat", chat, 99],
      ]);
      h.keep("with reactions", (await h.raw("link.messages", chat, 1e6, 200)).messages);
      await seen(h, "chats", (parts) => parts.chats);
      const runs = h.parts.runs.filter((run) => run.chatId === chat);
      await tries(h, [["retry", runs[0]?.id]]);
      // The new run takes a moment to show.
      await h.sleep(800);
      await h.idle(chat);
      h.keep("after retry", (await h.raw("link.messages", chat, 1e6, 200)).messages);
      await tries(h, [["retry", runs[0]?.id, { allowScript: true }]]);
      await h.sleep(800);
      await h.idle(chat);
      // Titles are asked for beside the turns, in no fixed order.
      h.keep("asked", h.model.asked.map((one) => one.last).filter((text) => !text.startsWith("<conversation>")));
      await seen(h, "runs", (parts) => parts.runs);
    },
  },
  {
    name: "messages: queued, sent now, unqueued, stopped",
    ignore: { ...LOOK, "\\.firstTokenMs$": "a measured time: how long the first word took" },
    model: (text) => (/title/i.test(text) ? "A greeting" : /stop me/.test(text) ? { text: "Halfway there", pace: 15000 } : /slow/.test(text) ? { text: "word ".repeat(150), pace: 80 } : "Done: " + text.slice(0, 30)),
    async run(h) {
      const ada = await make(h, "Ada");
      const chat = await chatOf(h, ada);
      const queued = () => h.parts.live?.queued?.[chat] ?? [];
      await h.raw("send", chat, "slow first");
      await h.until(() => h.parts.runs?.some((run) => run.chatId === chat && run.status === "Working"), "the turn to start");
      await tries(h, [
        ["send", chat, "second", { delivery: "queue", clientMessageId: "q2" }],
        ["send", chat, "third", { delivery: "queue", quote: "Q" }],
        ["send", chat, "fourth", { delivery: "queue" }],
      ]);
      await h.until(() => queued().length === 3, "three queued", 30000);
      await seen(h, "queued", (parts) => parts.live?.queued?.[chat] ?? null);
      const [two, three, four] = queued().map((item) => item.id);
      await tries(h, [["unqueue", chat, two], ["unqueue", chat, two], ["unqueue", "nobody", two], ["sendNow", chat, four, { mode: "interrupt" }]]);
      await h.idle(chat);
      await h.until(() => queued().length === 0, "the queue to drain", 40000);
      await h.idle(chat);
      await seen(h, "queued after", (parts) => parts.live?.queued?.[chat] ?? null);
      h.keep("messages", (await h.raw("link.messages", chat, 1e6, 200)).messages);
      await h.raw("send", chat, "stop me");
      // The first word is out and the next one is long in coming.
      await h.until(() => h.parts.live?.streams?.[chat], "the first word", 30000);
      await h.try("stop", chat);
      await h.idle(chat);
      h.keep("after stop", (await h.raw("link.messages", chat, 1e6, 200)).messages);
      await seen(h, "runs", (parts) => parts.runs);
      void three;
    },
  },
  {
    name: "bots: sections",
    ignore: LOOK,
    async run(h) {
      const ada = await make(h, "Ada");
      const work = await h.call("addSection", "Work");
      const home = await h.call("addSection", "  Home  ");
      await tries(h, [
        ["addSection", "work"],
        ["addSection", ""],
        ["addSection", "x".repeat(81)],
        ["addSection", 4],
        ["renameSection", work, "Office"],
        ["renameSection", work, "Office"],
        ["renameSection", work, "home"],
        ["renameSection", work, ""],
        ["renameSection", work, "x".repeat(81)],
        ["renameSection", "nothing", "x"],
        ["updateBot", ada, { section: home }],
        ["orderSections", [home, work]],
        ["orderSections", [work]],
        ["orderSections", [work, work]],
        ["orderSections", "x"],
        ["orderSections", [home, work, "nothing"]],
      ]);
      await seen(h, "sections", (parts) => [parts.sections, parts.bots.map((bot) => [bot.id, bot.section ?? null])]);
      await tries(h, [
        ["deleteSection", home],
        ["deleteSection", home],
        ["deleteSection", "nothing"],
        ["deleteSection"],
      ]);
      await seen(h, "sections after", (parts) => [parts.sections, parts.bots.map((bot) => [bot.id, bot.section ?? null])]);
    },
  },

  {
    name: "pictures: the person's, avatars, image settings, link previews",
    ignore: LOOK,
    model: (text) => (/title/i.test(text) ? "A greeting" : "Not a drawing."),
    async run(h) {
      await make(h, "Ada");
      await tries(h, [
        ["setMyAvatar", picture(64)],
        ["setMyAvatar", picture(16)],
        ["setMyAvatar", picture(600)],
        ["setMyAvatar", "data:image/gif;base64,AAAA"],
        ["setMyAvatar", "data:image/png;base64,AAAA"],
        ["setMyAvatar", 5],
        ["setMyAvatar", picture(64), picture(64)],
      ]);
      await seen(h, "me", (parts) => [parts.meta.me ?? null, parts.team ?? null]);
      await tries(h, [["setMyAvatar", null], ["setMyAvatar", ""]]);
      await own(h, "setMyAvatar", picture(32));
      await own(h, "setMyAvatar", "nothing");
      await seen(h, "me after", (parts) => [parts.meta.me ?? null, parts.team ?? null]);

      await tries(h, [
        ["avatars.list", {}],
        ["avatars.read", { id: "face-" + "0".repeat(64), format: "layers" }],
        ["avatars.read", { id: "nothing", format: "layers" }],
        ["avatars.read", { id: "face-" + "0".repeat(64), format: "png" }],
        ["avatars.save", { token: "0".repeat(48) }],
        ["avatars.save", { token: "x" }],
        ["avatars.cancel", { token: "0".repeat(48) }],
        ["avatars.result", { token: "0".repeat(48) }],
        ["avatars.generate", { description: "" }],
        ["avatars.generate", { description: "x".repeat(201) }],
        ["avatars.generate", {}],
        ["avatars.generate", { refine: "0".repeat(48) }],
      ]);
      const started = await h.raw("avatars.generate", { description: "A round green one" }).catch((error) => ({ error: error.message }));
      h.keep("generate", started.error ?? Object.keys(started));
      if (started.token) {
        await h.try("avatars.save", { token: started.token });
        await h.try("avatars.result", { token: started.token });
        await h.try("avatars.result", { token: started.token });
      }

      await tries(h, [
        ["images.settings"],
        ["images.set", { aspect: "16:9" }],
        ["images.set", { aspect: "7:7" }],
        ["images.set", { provider: "nothing" }],
        ["images.set", { provider: "openai", models: { openai: "gpt-image-1" } }],
        ["images.set", "x"],
        ["images.setKey", "openai", "not a key"],
        ["images.setKey", "openai", "sk-made-up-for-the-test"],
        ["images.setKey", "chatgpt", "x"],
        ["images.setKey", "nothing", "x"],
        ["images.setKey", "openai", null],
        ["images.test"],
        ["images.retry", "nothing", "nothing", "nothing"],
        ["images.set", { provider: null }],
        ["images.test"],
      ]);
      await own(h, "images.settings");
      await seen(h, "images", (parts) => parts.settings.images ?? null);

      // No public address is ever asked for: only ones that are refused without a request.
      await tries(h, [
        ["linkPreview", "not a link"],
        ["linkPreview", "ftp://example.com/a"],
        ["linkPreview", "file:///etc/hosts"],
        ["linkPreview", "http://127.0.0.1:1/"],
        ["linkPreview", "http://localhost/x"],
        ["linkPreview", ""],
        ["openLink", "https://example.com/"],
      ]);
      await own(h, "setPreferences", { linkPreviews: false });
      await tries(h, [["linkPreview", "http://127.0.0.1:1/"]]);
      // The test hosts have no window: opening is refused before anything is shown.
      await own(h, "openLink", "file:///etc/hosts");
      await own(h, "openLink", "not a link");
      await own(h, "openLink", "https://example.com/");
    },
  },

  {
    name: "chats: files and paths on this computer",
    ignore: { ...LOOK, "(inspectChatPaths|previewChatPath)\\.ok\\S*\\.version$": "a file's version is made of the times it was written, on each host its own" },
    async run(h) {
      const ada = await make(h, "Ada");
      await chatOf(h, ada);
      const folder = join(h.host.root, "home", "shared");
      mkdirSync(join(folder, "inner"), { recursive: true });
      const note = join(folder, "note.md");
      writeFileSync(note, "# A note\n\nOne line.\n");
      const gone = join(folder, "gone.txt");
      const photo = join(folder, "photo.png");
      writeFileSync(photo, Buffer.from(picture(64).split(",")[1], "base64"));
      await tries(h, [
        ["inspectChatPaths", [note, folder, gone]],
        ["previewChatPath", note],
        ["openChatPath", note],
        ["clipboardFiles"],
        ["savePastedFile", { name: "a.txt", data: Buffer.from("hello").toString("base64") }],
      ]);
      await own(h, "inspectChatPaths", [note, folder, gone, "relative.txt", 5]);
      await own(h, "inspectChatPaths", "x");
      await own(h, "inspectChatPaths", Array.from({ length: 21 }, () => note));
      await own(h, "previewChatPath", note);
      await own(h, "previewChatPath", note, { offset: 2, length: 4 });
      await own(h, "previewChatPath", folder);
      await own(h, "previewChatPath", gone);
      await own(h, "previewChatPath", 5);
      await own(h, "thumbnailChatPath", note);
      await own(h, "thumbnailChatPath", gone, 64);
      await own(h, "thumbnailChatPath", photo, 64);
      await own(h, "thumbnailChatPath", photo, 4);
      await own(h, "previewChatPath", photo);
      // Only paths that open nothing: the test hosts have no window to open one with.
      await own(h, "openChatPath", gone);
      await own(h, "openChatPath", gone, "reveal");
      await own(h, "openChatPath", note);
      await own(h, "openChatPath", note, "reveal");
      await own(h, "clipboardFiles");
      await own(h, "savePastedFile", { name: "a.txt", data: Buffer.from("hello").toString("base64") });
      await own(h, "savePastedFile", { name: "", data: "" });
      await own(h, "savePastedFile", { name: "../up.txt", data: Buffer.from("x").toString("base64") });
      await own(h, "savePastedFile", null);
    },
  },

  {
    name: "faces: downloaded ones, without the internet",
    ignore: LOOK,
    async run(h) {
      await make(h, "Ada");
      const none = "face-" + "1".repeat(64);
      await tries(h, [
        ["installedFaces"],
        ["faceCatalog"],
        ["installFace", none],
        ["ensureFaces", [none]],
        ["removeFace", none],
        ["purgeFaces"],
        ["renderGeneratedFace", none, {}],
      ]);
      await face(h, "installedFaces");
      await face(h, "installFace", none);
      await face(h, "installFace", "nothing");
      await face(h, "ensureFaces", []);
      await face(h, "ensureFaces", ["nothing", 5]);
      await face(h, "removeFace", "nothing");
      await face(h, "removeFace", none);
      await face(h, "purgeFaces");
      await face(h, "renderGeneratedFace", "nothing", {});
      await face(h, "renderGeneratedFace", none, "x");
    },
  },

  {
    name: "chats: titles asked for again",
    ignore: LOOK,
    model: (text) => (/title|<conversation>/i.test(text) ? "A walk in the park" : "Sure."),
    async run(h) {
      const ada = await make(h, "Ada");
      const chat = await chatOf(h, ada);
      await tries(h, [["regenerateChatTitle", chat], ["regenerateChatTitle", "nothing"], ["regenerateChatTitle"]]);
      await h.turn(chat, "Shall we walk?");
      await h.until(() => h.chat(chat)?.title === "A walk in the park", "the first title", 30000);
      await h.raw("renameChat", chat, "Mine");
      await h.try("regenerateChatTitle", chat);
      await h.sleep(1500);
      await seen(h, "title", (parts) => parts.chats.find((one) => one.id === chat)?.title);
    },
  },

  {
    name: "removal: what a deleted chat and bot leave on this computer",
    ignore: LOOK,
    model: (text) => (/title|<conversation>/i.test(text) ? "A greeting" : "Hello."),
    async run(h) {
      const ada = await make(h, "Ada");
      const bea = await make(h, "Bea");
      const chat = await chatOf(h, ada);
      await h.turn(chat, "Hi!");
      // The profile page's own way of changing a file: with what it showed before.
      const profile = await h.raw("botProfile", ada);
      await h.try("setBotProfile", ada, "PERSONALITY.md", "Calm.", profile.files.find((file) => file.name === "PERSONALITY.md")?.text);
      await h.sleep(800);
      const names = { [ada]: "Ada", [bea]: "Bea" };
      h.keep("with both", kept(h, names));
      await h.call("deleteChat", chat);
      await h.sleep(800);
      h.keep("chat gone", kept(h, names));
      await h.call("deleteBot", ada);
      await h.sleep(1200);
      h.keep("bot gone", kept(h, names));
      await tries(h, [["deleteBot", ada], ["deleteBot", bea], ["botProfile", ada]]);
      await seen(h, "left", (parts) => [parts.bots.map((bot) => bot.name), parts.chats.length]);
    },
  },

  {
    name: "removal: a deleted bot takes its chats, groups, tasks and routines",
    ignore: { ...LOOK, "\\.(next|nextRun|nextRunAt)$": "when the routine runs next" },
    async run(h) {
      const ada = await make(h, "Ada");
      const bea = await make(h, "Bea");
      const cy = await make(h, "Cy");
      const own = await chatOf(h, ada, "Ada's own");
      const pair = await h.call("createGroupChat", [ada, bea], "Pair");
      const three = await h.call("createGroupChat", [ada, bea, cy], "Three");
      await h.call("saveTask", { title: "For Ada", body: "x", botId: ada });
      await h.call("createRoutine", { botId: ada, name: "Morning", prompt: "Look.", cadence: { kind: "daily", time: "09:00" }, timezone: "UTC" });
      await h.raw("setBotToolPolicy", ada, "memory", "off");
      await h.call("setChatFlags", own, { pinned: true });
      const view = (parts) => ({
        bots: parts.bots.map((bot) => [bot.name, bot.hidden ?? null]),
        chats: parts.chats.map((chat) => [chat.title, chat.botId, chat.botIds ?? null]).sort((a, b) => a[0].localeCompare(b[0])),
        tasks: (parts.tasks ?? []).map((task) => [task.title, task.botId ?? null, task.status, task.assignee ?? null]),
        routines: (parts.routines ?? []).map((routine) => [routine.name, routine.botId]),
      });
      await seen(h, "before", view);
      await h.call("deleteBot", ada);
      await seen(h, "after", view);
      await tries(h, [["renameChat", own, "x"], ["renameChat", pair, "x"], ["renameChat", three, "Two now"], ["botTools", ada]]);
      await seen(h, "at the end", view);
    },
  },

  {
    name: "team: what a member may do with bots and chats",
    ignore: LOOK,
    model: (text) => (/title|<conversation>/i.test(text) ? "A greeting" : "Hello."),
    run: scene(async (h) => {
      const ada = await make(h, "Ada");
      const mine = await chatOf(h, ada, "The owner's own");
      const invite = await h.call("link.team.createInvite", { maxUses: 5 });
      h.known["<code>"] = invite.code;
      const member = await memberPhone(h, invite, "Plain");
      const bots = () => member.parts.bots.map((bot) => bot.name);
      h.keep("Plain sees", { bots: bots(), chats: (member.parts.chats ?? []).map((chat) => chat.title) });
      await member.try("addBot", { name: "Mem", role: "r", instructions: "i" });
      await member.try("updateBot", ada, { name: "Taken" });
      await member.try("duplicateBot", ada);
      await member.try("deleteBot", ada);
      await member.try("botProfile", ada);
      await member.try("setBotProfile", ada, "PERSONALITY.md", "x", "");
      await member.try("botTools", ada);
      await member.try("setBotToolPolicy", ada, "bash", "off");
      await member.try("setBotAccess", ada, {});
      await member.try("setLook", ada, null);
      await member.try("renameChat", mine, "Theirs");
      await member.try("deleteChat", mine);
      await member.try("setChatFlags", mine, { pinned: true });
      await member.try("send", mine, "Hello");
      await member.try("forkChat", mine, 0);
      await member.try("exportChatText", mine);
      await member.try("chatUsage", mine);
      await member.try("regenerateChatTitle", mine);
      const theirs = await member.try("createChat", ada);
      if (theirs) {
        await member.until(() => member.parts.chats?.some((chat) => chat.id === theirs), "the member's chat");
        await member.try("renameChat", theirs, "A member's chat");
        await member.try("setChatFlags", theirs, { pinned: true });
        await member.try("markChatsRead", [theirs, mine]);
        await member.try("link.chat.typing", theirs, true);
        const section = await member.try("link.chats.addSection", "Theirs");
        if (section) {
          await member.try("link.chats.setSection", theirs, section);
          await member.try("link.chats.renameSection", section, "Still theirs");
          await member.try("link.chats.orderSections", [section]);
          await member.try("link.chats.deleteSection", section);
        }
        await member.try("deleteChat", theirs);
      }
      await member.try("addSection", "x");
      await member.try("createGroupChat", [ada, ada], "x");
      await member.try("setMyAvatar", picture(64));
      await member.try("personalities", ada);
      await member.try("setPersonality", ada, { op: "save", name: "Theirs", text: "x" });
      await member.try("market.personalityList");
      await member.try("market.templateInstall", "nothing");
      await member.try("agents.template", "nothing@botkins-app");
      await member.try("linkPreview", "http://127.0.0.1:1/");
      await member.try("images.settings");
      await member.try("images.setKey", "openai", "x");
      await member.try("avatars.list", {});
      await member.try("inspectChatPaths", [h.host.root]);
      await member.try("saveTemplate", ada, {});
      await member.try("importableAgents");
      await member.try("warmChat", mine);
      await seen(h, "owner's view", (parts) => [parts.bots.map((bot) => bot.name), parts.chats.map((chat) => chat.title).sort()]);
    }),
  },
];
