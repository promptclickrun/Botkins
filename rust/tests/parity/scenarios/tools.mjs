// Every tool that a bot can use, in each kind of chat: the ones it is given, and the ones it finds by
// searching. A tool that nobody offers any more shows nowhere else: the bot only says it can't.
import { join } from "node:path";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { resultOf } from "../model.mjs";
import { nativeCards, sameLoading } from "../tool-contract.mjs";
import { memberPhone, own, scene } from "../team-lib.mjs";

const title = (text) => text.startsWith("<conversation>") && text.endsWith("Reply with the title.");
const nameOf = (tool) => tool.function.name.replace(/^botkins(?:-[0-9a-f]{16})?_/, "");
const offered = (body, name) => body.tools?.find((item) => nameOf(item) === name)?.function.name;
/** The families of the tools (tool-policy.mjs), and none for what has no family. */
const FAMILIES = "a2ui apps board browser claudeArtifacts composio computerUse help hooks images mac memory merchant nodes notes panels payments people phone plugins profile projects reactions routines scriptCommands secureInputs sessions sidepane simulators subagents tasks teamwork updates usage wiki workflows".split(" ");

/** The tools that only the Rust host has. */
const NEWER = ["page_check", "manage_widget"];
/** A search answers with eight tools. "panels" has nine with manage_widget, so its last one isn't among them. */
const NINTH = { ["\\.found\\[" + FAMILIES.indexOf("panels") + "\\]\\[1\\]\\[7\\]"]: "the list of a family ends at eight, and manage_widget is one of them" };

// History can replay tool receipts. A previous search says nothing about
// what this turn can see after the person's permissions have changed.
const thisTurn = ({ messages }) => messages.slice(messages.findLastIndex(message => message.role === "user") + 1)
  .filter(message => message.role === "tool");

/** Asks for every family in turn; what each search answers is in `body.messages`. */
const looksAround = (text, body) => {
  if (title(text)) return "Tools";
  const done = thisTurn(body).length;
  const search = offered(body, "tool_search");
  if (!/look around/i.test(text) || !search) return "Nothing to do.";
  if (done >= FAMILIES.length) return "Done.";
  return { tools: [{ name: search, arguments: { query: "*", family: FAMILIES[done] } }] };
};

/** Waits until the turn that looks around has asked for everything, `count` times by now. */
const looked = (h, count) => {
  const ends = () => h.model.asked.filter(({ last, body }) => /look around/i.test(last) && !title(last) && thisTurn(body).length === FAMILIES.length).length;
  return h.until(() => ends() >= count, "the look around number " + count, 60000);
};

/** What the last request of a chat's turn was given and found. */
const seen = (h, asynchronous = false) => {
  const body = h.model.asked.findLast((asked) => /look around/i.test(asked.last) && !title(asked.last))?.body ?? { messages: [] };
  const found = thisTurn(body).map((message, at) => {
    const text = typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join("");
    try {
      const answer = JSON.parse(text);
      return [FAMILIES[at], answer.results?.map((tool) => [tool.name, tool.description]), answer.total_deferred];
    } catch {
      return [FAMILIES[at], text];
    }
  });
  assert.equal(found.length, FAMILIES.length, "every family must have a response in this turn");
  // What came after the JavaScript host was frozen is taken out of what was found and counted.
  const newer = new Set(found.flatMap(([, results]) => (Array.isArray(results) ? results.map(([name]) => name) : [])).filter((name) => NEWER.includes(name)));
  const asThere = ([family, results, total]) => [family, results?.filter(([name]) => !newer.has(name)), total && total - newer.size];
  const given = (body.tools ?? []).map((tool) => [nameOf(tool), tool.function.description, tool.function.parameters]);
  return { given: h.host.kind === "js" ? nativeCards(given, asynchronous) : given, found: found.map((one) => (one.length === 3 ? asThere(one) : one)) };
};

const robin = async (h, more = {}) => {
  await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer the person directly.", color: "blue", ...more });
  return h.until(() => h.parts.bots?.find((bot) => bot.name === "Robin"), "the new bot");
};
const opened = async (h, made) => {
  const id = made?.id ?? made;
  await h.until(() => h.chat(id), "the new chat");
  return id;
};

export default [
  {
    name: "a new computer's list of tools is whole after its first reply",
    ignore: {
      "tools\\.(check|install)_app_update$": "the JavaScript test host has no desktop updater and words its two tools for a host without one",
      "tools\\.page_check$": "only the Rust host draws a page",
      "tools\\.manage_widget$": "only the Rust host lets a bot manage widgets",
    },
    model: () => "Hello.",
    async run(h) {
      const bot = await robin(h);
      const chat = await opened(h, await h.raw("createChat", bot.id));
      await h.turn(chat, "Hi");
      // The table is written behind the reply.
      const rows = await h.until(() => {
        const db = new DatabaseSync(join(h.host.root, "data/workspace.db"), { readOnly: true });
        try {
          const found = db.prepare("SELECT name, family, short_description FROM tool_catalog ORDER BY name").all();
          return found.some((row) => row.name === "wiki_write") && found;
        } finally {
          db.close();
        }
      }, "the whole list of tools");
      const tools = Object.fromEntries(rows.map((row) => [row.name, row.family + ": " + row.short_description]));
      if (h.host.kind === "js" && tools.ask_teammate === "teamwork: Ask a teammate and wait up to four minutes.") {
        delete tools.ask_teammate;
        tools.delegate_teammate = "teamwork: Delegate work to a teammate.";
      }
      h.keep("tools", tools);
    },
  },
  {
    name: "the tools of a chat, given and found",
    ignore: NINTH,
    model: looksAround,
    async run(h) {
      const bot = await robin(h);
      await sameLoading(h, bot);
      const chat = await opened(h, await h.raw("createChat", bot.id));
      await h.turn(chat, "Look around");
      h.keep("a chat", seen(h));
      // What the person switches on brings its tools with it.
      await h.try("setPreferences", { computerUse: true, deviceSimulators: true });
      await h.turn(chat, "Look around again");
      h.keep("with more switched on", seen(h));
    },
  },
  {
    name: "the tools of a group, of a project's chat and of a side question",
    ignore: NINTH,
    model: looksAround,
    async run(h) {
      const bot = await robin(h);
      await sameLoading(h, bot);
      await h.raw("addBot", { name: "Wren", role: "Writer", instructions: "Write.", color: "green" });
      const wren = await h.until(() => h.parts.bots?.find((one) => one.name === "Wren"), "the second bot");
      const group = await opened(h, await h.raw("createGroupChat", [bot.id, wren.id], "Both"));
      await h.turn(group, "Look around @Robin");
      h.keep("a group", seen(h));
      await h.raw("createProject", { name: "Garden" });
      const project = await h.until(() => h.parts.projects?.find((one) => one.name === "Garden"), "the project");
      const chat = await opened(h, await h.raw("startProjectChat", [bot.id], project.id));
      await h.turn(chat, "Look around");
      h.keep("a project's chat", seen(h, true));
    },
  },
  {
    name: "the tools of a routine's turn, of a task's and of a script's follow-up",
    model: looksAround,
    async run(h) {
      const bot = await robin(h);
      await sameLoading(h, bot);
      const routine = await h.raw("createRoutine", { botId: bot.id, name: "Morning check", prompt: "Look around.", cadence: { kind: "daily", time: "07:30" }, timezone: "UTC" });
      await h.raw("runRoutine", routine?.id ?? routine);
      await looked(h, 1);
      h.keep("a routine", seen(h));
      const project = await h.raw("createProject", { name: "Board" });
      const task = await h.raw("saveTask", { title: "Look around", body: "Look around.", botId: bot.id, projectId: project?.id ?? project });
      await h.raw("startTask", task?.id ?? task);
      await looked(h, 2);
      h.keep("a task", seen(h));
    },
  },
  {
    name: "the tools of a team member's chat",
    model: looksAround,
    run: scene(async (h) => {
      const bot = await robin(h);
      await sameLoading(h, bot);
      const perms = { agents: ["view", "chat"], chats: ["view", "create"], today: ["view"], wiki: ["view"], skills: ["read", "use"], mcp: ["view", "use"], plugins: ["view", "use"], projects: ["view"], tasks: ["view", "create"], workflows: ["view"], routines: ["view"], settings: [] };
      await h.raw("link.team.saveRole", { id: "r_7A8B9C0D1E", name: "Chatter", perms, bots: [bot.id], projects: [], pages: "all", workflows: [] });
      await h.raw("link.team.saveGroup", { id: "g_crew", name: "Crew", roleId: "r_7A8B9C0D1E" });
      const invite = await own(h, "createTeamInvite", { groupId: "g_crew", days: 1, maxUses: 1 });
      const member = await memberPhone(h, invite, "Ann's phone", { device: { name: "Ann's phone", platform: "ios", kind: "phone", person: "Ann" }, group: "g_crew" });
      const made = await member.raw("createChat", bot.id);
      await member.raw("send", made?.id ?? made, "Look around");
      await looked(h, 1);
      h.keep("a member's chat", seen(h));
    }),
  },
  {
    name: "where the person is, by each source that can know",
    model: (text, body) => {
      if (title(text)) return "Where I am";
      const done = resultOf(body);
      if (done !== null) return "It said: " + done;
      const call = offered(body, "tool_call");
      if (!/where am i/i.test(text) || !call) return "Nothing to do.";
      const stated = /I am in (\w+)/.exec(text)?.[1];
      return { tools: [{ name: call, arguments: { name: "resolve_location", args: { ...(stated && { stated_in_chat: stated }) } } }] };
    },
    async run(h) {
      const bot = await robin(h);
      const chat = await opened(h, await h.raw("createChat", bot.id));
      const asks = async (label, text, options) => h.keep(label, (await h.turn(chat, text, options)).at(-1)?.text);
      await asks("nobody knows", "Where am I?");
      await asks("said in the chat", "I am in Lisbon. Where am I?");
      await asks("sent with the message", "Where am I now?", { location: { city: "Berlin", latitude: 52.52, longitude: 13.4 } });
      await asks("not kept from the message before", "Where am I, again?");
      await h.call("setBotProfile", bot.id, "USER.md", "", "# The person\n\n- Home address: 1 Main Street, Springfield\n");
      await asks("the address in their file", "Where am I, then?");
      await h.raw("addBot", { name: "Wren", role: "Writer", instructions: "Write.", color: "green" });
      const wren = await h.until(() => h.parts.bots?.find((one) => one.name === "Wren"), "the second bot");
      const group = await opened(h, await h.raw("createGroupChat", [bot.id, wren.id], "Shared"));
      h.keep("in a group", (await h.turn(group, "Where am I? @Robin")).at(-1)?.text);
    },
  },
];
