// Spaces and their panels, goals, routines, workflows, channels, the Proactive agent, upkeep,
// cards, frames, recipes and MCP app views, as a phone uses them.
import { resultOf } from "../model.mjs";
import { memberPhone, own, ownerPhone, scene } from "../team-lib.mjs";
import { fileURLToPath } from "node:url";

/** Waits until the phone's list of spaces says `check`, and keeps it. */
const spacesNow = (h, check, label) => h.part("spaces", (list) => check(list), (list) => list);
const byName = (name) => (list) => list.some((one) => one.name === name);
const gone = (name) => (list) => !list.some((one) => one.name === name);
const start = async (h) => {
  await h.raw("addBot", { name: "Ada", role: "Answers questions", instructions: "You answer questions.", color: "blue" });
  const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Ada"), "the new bot");
  const id = await h.raw("createChat", bot.id);
  const chat = await h.until(() => h.chat(id?.id ?? id), "the new chat");
  return { bot, chat };
};

const PANEL = {
  key: "garden-log",
  title: "Garden log",
  sqlite: true,
  asks: ["What grew?", "What next?"],
  blocks: [
    { type: "markdown", text: "Hello **garden**" },
    { type: "html", html: "<div id=x>garden</div><script>botkins.state.get()</script>", data: { rows: 1 } },
  ],
};

const VIEW_SERVER = fileURLToPath(new URL("../fixtures/mcp-view.mjs", import.meta.url));

const SURFACE = {
  version: "1.0",
  createSurface: {
    surfaceId: "trip",
    catalogId: "https://botkins.app/a2ui/catalog/v1.json",
    sendDataModel: true,
    components: [
      { id: "root", component: "Column", children: ["say", "list", "go"] },
      { id: "say", component: "Text", text: "Pack for the trip" },
      { id: "list", component: "Checklist", items: { "@path": "/items" } },
      { id: "go", component: "Button", child: "say", action: { event: { name: "go", context: { n: 1 } } } },
    ],
    dataModel: { items: [{ id: "pack", label: "Pack" }], done: [], count: 0 },
  },
};

export default [
  {
    name: "spaces: made, renamed and removed",
    async run(h) {
      await h.part("spaces");
      const id = await h.call("spaces.create", { name: "Garden" });
      await h.try("spaces.create", {});
      await h.try("spaces.create", { name: "   " });
      await h.try("spaces.create", { name: "x".repeat(41) });
      await h.try("spaces.create", { name: "y".repeat(40) });
      await spacesNow(h, byName("y".repeat(40)));
      await h.try("spaces.create", "Garden");
      await spacesNow(h, byName("Garden"));
      await h.call("spaces.read", id);
      await h.try("spaces.read", "s_nonexistent");
      await h.try("spaces.read", 12);
      await h.call("spaces.rename", id, "Orchard");
      await h.try("spaces.rename", id, "Orchard");
      await h.try("spaces.rename", id, "");
      await h.try("spaces.rename", "s_missing", "Nope");
      await spacesNow(h, byName("Orchard"));
      const spaces = h.parts.spaces;
      const builtin = spaces.find((one) => one.name === "Today");
      h.keep("builtin", builtin);
      await h.try("spaces.rename", builtin.id, "Mine");
      await h.try("spaces.remove", builtin.id);
      await h.call("spaces.remove", id);
      await h.try("spaces.remove", id);
      await spacesNow(h, gone("Orchard"));
    },
  },
  {
    name: "a panel: state, notes, versions and database",
    model: (text, body) => {
      if (/title/i.test(text) && !body.tools) return "A panel";
      if (resultOf(body) !== null) return "Made it.";
      return { tools: [{ name: "botkins_tool_call", arguments: { name: "today_publish", args: PANEL } }] };
    },
    async run(h) {
      const { bot, chat } = await start(h);
      h.keep("messages", await h.turn(chat.id, "Make a panel."));
      const today = h.parts.spaces.find((one) => one.name === "Today");
      const read = await h.call("spaces.read", today.id);
      const panel = read.panels[0];
      const id = panel.id;
      // State: merged by top-level keys, null removes one.
      await h.call("spaces.patchState", id, { done: ["a"], count: 2 }, "Ticked a");
      await h.call("spaces.patchState", id, { count: null, extra: { deep: true } });
      await h.try("spaces.patchState", id, [1, 2]);
      await h.try("spaces.patchState", id, "no");
      await h.try("spaces.patchState", id, null);
      await h.try("spaces.patchState", "missing", { a: 1 });
      await h.try("spaces.patchState", id, { big: "x".repeat(70000) });
      await h.try("spaces.patchState", id, Object.fromEntries(Array.from({ length: 201 }, (_, n) => ["k" + n, n])));
      h.keep("read after state", (await h.raw("spaces.read", today.id)).panels[0]);
      // Notes.
      const note = await h.call("spaces.note", id, "Remember the seeds");
      await h.try("spaces.note", id, "");
      await h.try("spaces.note", id, "n".repeat(2001));
      await h.try("spaces.note", "missing", "hello");
      await h.call("spaces.removeNote", id, note);
      await h.try("spaces.removeNote", id, note);
      await h.try("spaces.removeNote", "missing", "n_x");
      // The database of the panel.
      await h.call("spaces.dbExec", id, "CREATE TABLE seeds (id INTEGER PRIMARY KEY, name TEXT)");
      await h.call("spaces.dbExec", id, "INSERT INTO seeds (name) VALUES (?)", ["basil"]);
      await h.call("spaces.dbExec", id, "INSERT INTO seeds (name) VALUES (?), (?)", ["mint", "dill"]);
      await h.call("spaces.dbQuery", id, "SELECT id, name FROM seeds ORDER BY id");
      await h.call("spaces.dbQuery", id, "SELECT count(*) AS n FROM seeds WHERE name <> ?", ["mint"]);
      await h.try("spaces.dbQuery", id, "DELETE FROM seeds");
      await h.try("spaces.dbQuery", id, "SELECT * FROM missing_table");
      await h.try("spaces.dbQuery", id, "");
      await h.try("spaces.dbQuery", id, "SELECT 1; SELECT 2");
      await h.try("spaces.dbQuery", id, "PRAGMA table_info(seeds)");
      await h.try("spaces.dbQuery", id, "SELECT ?", [1, 2]);
      await h.try("spaces.dbExec", id, "DROP DATABASE x");
      await h.try("spaces.dbExec", id, "ATTACH DATABASE 'x.db' AS other");
      await h.try("spaces.dbExec", id, "SELECT 1");
      await h.try("spaces.dbExec", id, "INSERT INTO nowhere VALUES (1)");
      await h.try("spaces.dbExec", id, "DROP TABLE seeds");
      await h.try("spaces.dbExec", "missing", "SELECT 1");
      await h.try("spaces.dbQuery", "missing", "SELECT 1");
      // Versions and rollback.
      const versions = await h.call("spaces.versions", id);
      h.keep("versions of missing", await h.try("spaces.versions", "missing"));
      await h.try("spaces.rollback", id, "v9");
      await h.try("spaces.rollback", id, "");
      await h.try("spaces.rollback", id, 7);
      await h.try("spaces.rollback", id, versions.liveVersion ? "v" + versions.liveVersion : "v1");
      await h.try("spaces.rollback", "missing", "v1");
      const snapshot = await h.call("spaces.exportSnapshot", id);
      h.keep("snapshot", typeof snapshot === "string" ? snapshot.length : Object.keys(snapshot));
      await h.try("spaces.exportSnapshot", "missing");
      h.keep("panel after", (await h.raw("spaces.read", today.id)).panels[0]);
    },
  },
  {
    name: "routines: cadences, previews and errors",
    async run(h) {
      const { bot } = await start(h);
      const ok = { botId: bot.id, name: "Morning check", prompt: "Look around." };
      for (const [cadence, timezone] of [
        [{ kind: "daily", time: "09:00" }, "America/New_York"],
        [{ kind: "daily", time: "09:00" }, "Asia/Kolkata"],
        [{ kind: "daily", time: "00:30" }, "Pacific/Auckland"],
        [{ kind: "daily", time: "9:05" }, "Europe/London"],
        [{ kind: "weekdays", time: "17:45" }, "Australia/Lord_Howe"],
        [{ kind: "weekly", time: "08:00", days: [1, 3, 5] }, "America/Los_Angeles"],
        [{ kind: "weekly", time: "08:00", days: ["Mon", "friday", "sun", 1] }, "UTC"],
        [{ kind: "weekly", time: "08:00", days: ["Mon", "Funday"] }, "UTC"],
        [{ kind: "weekly", time: "08:00", days: [] }, "UTC"],
        [{ kind: "weekly", time: "08:00", days: [0, 1, 2, 3, 4, 5, 6, 7] }, "UTC"],
        [{ kind: "weekly", time: "08:00", days: [9] }, "UTC"],
        [{ kind: "once", date: "2099-03-14", time: "12:00" }, "Asia/Tokyo"],
        [{ kind: "once", date: "2099-02-30", time: "12:00" }, "Asia/Tokyo"],
        [{ kind: "once", date: "2020-01-01", time: "12:00" }, "UTC"],
        [{ kind: "once", date: "next week", time: "12:00" }, "UTC"],
        [{ kind: "once", date: "2099-03-14", time: "25:00" }, "UTC"],
        [{ kind: "custom", cron: "*/30 9-17 * * 1-5" }, "Europe/Berlin"],
        [{ kind: "custom", cron: "  0   6  *   * * " }, "Europe/Berlin"],
        [{ kind: "custom", cron: "not a cron" }, "UTC"],
        [{ kind: "custom", cron: "" }, "UTC"],
        [{ kind: "custom", cron: "0 0 31 2 *" }, "UTC"],
        [{ kind: "geofence", label: "Home", event: "enter" }, "UTC"],
        [{ kind: "geofence", label: "Home", event: "sideways" }, "UTC"],
        [{ kind: "geofence", label: "12 Elm Street" }, "UTC"],
        [{ kind: "geofence", label: "" }, "UTC"],
        [{ kind: "yearly" }, "UTC"],
        [{ kind: "daily", time: "09:00" }, "Mars/Olympus"],
        [{ kind: "daily", time: "09:00" }, "x".repeat(65)],
        [{ kind: "daily", time: "09:00" }, 12],
        [{ kind: "daily", time: "09:00" }, ""],
        [{ kind: "daily", time: "09:00" }, undefined],
        [{ kind: "daily" }, "UTC"],
        [null, "UTC"],
        ["daily", "UTC"],
      ]) await h.try("previewCadence", cadence, timezone);
      await h.try("previewCadence");
      // The same cadences when a routine is made.
      const made = [];
      for (const cadence of [
        { kind: "daily", time: "07:30" },
        { kind: "weekdays", time: "18:00" },
        { kind: "weekly", time: "10:00", days: [6, 0] },
        { kind: "custom", cron: "15 * * * *" },
        { kind: "once", date: "2099-05-05", time: "05:05" },
      ]) made.push(await h.call("createRoutine", { ...ok, name: "R " + cadence.kind, cadence, timezone: "Europe/Paris" }));
      await h.try("createRoutine", { ...ok, cadence: { kind: "daily", time: "07:30" }, name: "" });
      await h.try("createRoutine", { ...ok, cadence: { kind: "daily", time: "07:30" }, name: "n".repeat(81) });
      await h.try("createRoutine", { ...ok, cadence: { kind: "daily", time: "07:30" }, prompt: "" });
      await h.try("createRoutine", { ...ok, cadence: { kind: "daily", time: "07:30" }, prompt: "p".repeat(4001) });
      await h.try("createRoutine", { ...ok, cadence: { kind: "daily", time: "07:30" }, botId: "nobody" });
      await h.try("createRoutine", { ...ok, cadence: { kind: "once", date: "2001-01-01", time: "01:00" } });
      await h.try("createRoutine", { ...ok, cadence: { kind: "daily", time: "07:30" }, timezone: "Nowhere/Land" });
      await h.try("createRoutine", { ...ok, cadence: { kind: "daily", time: "07:30" }, deliver: { to: "moon" } });
      await h.try("createRoutine", { ...ok, cadence: { kind: "daily", time: "07:30" }, deliver: { to: "none", chatId: "x" } });
      await h.try("createRoutine", { ...ok, cadence: { kind: "daily", time: "07:30" }, deliver: { to: "chat" } });
      await h.try("createRoutine", { ...ok, cadence: { kind: "daily", time: "07:30" }, deliver: { to: "feed", category: "x" } });
      await h.try("createRoutine", { ...ok, cadence: { kind: "daily", time: "07:30" }, deliver: { to: "goal", category: "nonsense" } });
      await h.try("createRoutine", { ...ok, cadence: { kind: "daily", time: "07:30" }, deliver: { to: "feed", extra: 1 } });
      await h.try("createRoutine", { ...ok, cadence: { kind: "daily", time: "07:30" }, deliver: "feed" });
      await h.try("createRoutine", { ...ok, cadence: { kind: "daily", time: "07:30" }, notify: "yes" });
      await h.try("createRoutine", { ...ok, cadence: { kind: "daily", time: "07:30" }, deleteAfterRun: true });
      await h.try("createRoutine", { ...ok, cadence: { kind: "daily", time: "07:30" }, deleteAfterRun: "yes" });
      await h.try("createRoutine", { ...ok, cadence: { kind: "daily", time: "07:30" }, script: "" });
      await h.try("createRoutine", { ...ok, cadence: { kind: "daily", time: "07:30" }, model: { provider: "nope", model: "nope" } });
      await h.try("createRoutine", { ...ok, cadence: { kind: "daily", time: "07:30" }, notify: false, notifyTargets: { people: ["owner"] } });
      await h.try("createRoutine", { ...ok, cadence: { kind: "daily", time: "07:30" }, scriptInput: { a: 1 } });
      await h.call("createRoutine", { ...ok, name: "Quiet", cadence: { kind: "daily", time: "11:00" }, deliver: { to: "feed" }, notify: false, lightContext: true });
      await h.call("createRoutine", { ...ok, name: "One shot", cadence: { kind: "once", date: "2099-05-05", time: "05:05" }, deleteAfterRun: true, deliver: { to: "none" } });
      await h.call("createRoutine", { ...ok, name: "Places", cadence: { kind: "geofence", label: "Home", event: "exit" } });
      await h.part("chats", (chats) => chats.filter((chat) => chat.schedules?.some?.((one) => one.routine)).length >= 8);
      h.keep("routines", h.parts.chats.filter((chat) => chat.schedules?.some?.((one) => one.routine)).map((chat) => ({ title: chat.title, schedules: chat.schedules })).sort((a, b) => a.title.localeCompare(b.title)));
    },
  },
  {
    name: "panels: place, size, routine and refresh",
    model: (text, body) => {
      if (/title/i.test(text) && !body.tools) return "A panel";
      if (/Refresh your Today panel/.test(text)) return resultOf(body) === null ? { tools: [{ name: "botkins_tool_call", arguments: { name: "today_publish", args: { ...PANEL, key: "garden-log", revision: 1, title: "Garden log, fresher", blocks: [{ type: "markdown", text: "Fresh" }] } } }] } : "Refreshed.";
      if (/today-panel/.test(text)) return "Starting that panel.";
      if (resultOf(body) !== null) return "Made it.";
      if (/second/i.test(text)) return { tools: [{ name: "botkins_tool_call", arguments: { name: "today_publish", args: { key: "second-one", title: "Second", blocks: [{ type: "list", items: ["a", "b"] }], state: { n: 1 } } } }] };
      return { tools: [{ name: "botkins_tool_call", arguments: { name: "today_publish", args: PANEL } }] };
    },
    async run(h) {
      const { chat } = await start(h);
      await h.turn(chat.id, "Make a panel.");
      await h.turn(chat.id, "Make a second panel.");
      const today = h.parts.spaces.find((one) => one.name === "Today");
      const { panels } = await h.call("spaces.read", today.id);
      const [first, second] = panels;
      h.keep("order", panels.map((one) => one.key));
      for (const action of ["hide", "show", "small", "tall", "wide", "later", "earlier", "bogus", ""]) await h.try("changePanel", first.id, action);
      await h.try("changePanel", "missing", "hide");
      await h.try("changePanel", first.id);
      h.keep("after changes", (await h.raw("spaces.read", today.id)).panels.map((one) => [one.key, one.size, one.hidden]));
      // Another space, and moving between.
      const garden = await h.call("spaces.create", { name: "Garden" });
      await h.call("spaces.movePanel", second.id, { spaceId: garden });
      await h.try("spaces.movePanel", second.id, { spaceId: garden });
      await h.try("spaces.movePanel", second.id, { spaceId: garden, before: first.id });
      await h.try("spaces.movePanel", second.id, { spaceId: "missing" });
      await h.try("spaces.movePanel", "missing", { spaceId: garden });
      await h.call("spaces.movePanel", first.id, { spaceId: garden, before: second.id });
      await h.call("spaces.movePanel", first.id, { spaceId: garden });
      await h.try("spaces.movePanel", first.id, { spaceId: garden, before: first.id });
      await h.try("spaces.movePanel", first.id);
      h.keep("garden", await h.raw("spaces.read", garden));
      h.keep("today", await h.raw("spaces.read", today.id));
      // The routine of a panel.
      const set = (data) => h.try("routine", first.id, data);
      await set({ action: "set", cron: "0 8 * * *", prompt: "Look at the garden.", timezone: "Asia/Tokyo" });
      await set({ action: "set", cron: "*/5 * * * *", prompt: "Often." });
      await set({ action: "set", cron: "nonsense", prompt: "x" });
      await set({ action: "set", cron: "0 8 * * *", prompt: "" });
      await set({ action: "set", cron: "", prompt: "x" });
      await set({ action: "set", cron: "0 8 * * *", prompt: "x", timezone: "Mars/Base" });
      await set({ action: "set", cron: "0 8 * * *", prompt: "x".repeat(4001) });
      await set({ action: "pause" });
      await set({ action: "resume" });
      await set({ action: "pause" });
      await set({ action: "resume" });
      await set({ action: "fly" });
      await set({ action: "remove" });
      await set({ action: "pause" });
      await set({});
      await h.try("routine", "missing", { action: "remove" });
      await set({ action: "set", cron: "30 6 * * 1-5", prompt: "Check the beds." });
      // A refresh, by a turn.
      await h.try("refreshPanel", "missing");
      await h.call("refreshPanel", first.id);
      await h.until(() => h.model.asked.some((one) => /Refresh your Today panel/.test(one.last)) && h.parts.runs?.some((run) => run.trigger === "manual"), "the refresh");
      await h.until(() => h.parts.runs?.every((run) => run.status !== "Working"), "the refresh to end", 30000);
      h.keep("asked", h.model.asked.map((one) => one.last).filter((text) => /Refresh/.test(text)));
      h.keep("garden after refresh", await h.raw("spaces.read", garden));
      // Deleting.
      await h.call("changePanel", second.id, "delete");
      await h.try("changePanel", second.id, "delete");
      h.keep("garden at the end", await h.raw("spaces.read", garden));
    },
    ignore: { "garden after refresh.*refreshChatId": "the refresh chat is made by the host; its id is a made-up one" },
  },
  {
    name: "goals: made, noted, progress and leads",
    async run(h) {
      const { bot } = await start(h);
      const goal = await h.call("goalCreate", { title: "Learn to bake", body: "Bread first.", category: "interests", links: [{ label: "Recipe", url: "https://example.com/bread" }, { url: 12 }], botId: bot.id });
      const id = goal.id ?? goal;
      await h.try("goalCreate", {});
      await h.try("goalCreate", { title: "   " });
      await h.try("goalCreate", { title: "t".repeat(201) });
      await h.try("goalCreate", { title: "A", body: "b".repeat(4001) });
      await h.try("goalCreate", { title: "A", category: "c".repeat(81) });
      await h.try("goalCreate", { title: "A", botId: "nobody" });
      await h.try("goalCreate", { title: "A", spaceId: "nowhere" });
      await h.try("goalCreate", { title: "A", parentGoalId: "nowhere" });
      await h.try("goalCreate", { title: "A", links: new Array(21).fill({ url: "https://x.example" }) });
      await h.try("goalCreate", { title: "A", linkedRoutineIds: new Array(21).fill("r") });
      await h.try("goalCreate", "text");
      const sub = await h.call("goalCreate", { title: "Sourdough", parentGoalId: id });
      await h.call("goalCreate", { title: "Pastry", category: "other", notToday: true });
      await h.call("goalRead", id);
      await h.call("goalRead", id, { progressLimit: 5, briefLimit: 2, includeBriefContent: false, notesLimit: 3, filesLimit: 3 });
      await h.try("goalRead", id, { progressLimit: 0 });
      await h.try("goalRead", id, { progressLimit: 201 });
      await h.try("goalRead", id, { briefLimit: 21 });
      await h.try("goalRead", id, { notesLimit: 1.5 });
      await h.try("goalRead", id, []);
      await h.try("goalRead", "");
      await h.try("goalRead", "nowhere");
      await h.try("goalRead");
      await h.call("goalDocSave", id, "# Learn to bake\n\nWeekly practice.\n");
      await h.try("goalDocSave", id, "x".repeat(16 * 1024 + 1));
      await h.try("goalDocSave", id, 5);
      await h.try("goalDocSave", "nowhere", "text");
      await h.call("goalNoteSave", id, "dough.md", "Hydration 70%.");
      await h.call("goalNoteSave", id, "sub/starter.md", "Feed daily.");
      await h.try("goalNoteSave", id, "../escape.md", "no");
      await h.try("goalNoteSave", id, "/abs.md", "no");
      await h.try("goalNoteSave", id, "", "no");
      await h.try("goalNoteSave", id, "a.md", "x".repeat(256 * 1024 + 1));
      await h.try("goalNoteSave", id, "a.md", 5);
      await h.try("goalNoteSave", id, "a\0.md", "x");
      await h.try("goalNoteSave", id, "notes.txt", "wrong kind?");
      await h.try("goalNoteSave", id, "CON.md", "reserved?");
      await h.call("goalProgressAdd", id, "Baked the first loaf");
      await h.call("goalProgressAdd", id, { text: "Second loaf", tags: ["bread", " ", "x".repeat(61), "ok"], evidence: { chatId: "c1", quote: "q" } });
      await h.try("goalProgressAdd", id, "");
      await h.try("goalProgressAdd", id, { text: "t".repeat(4001) });
      await h.try("goalProgressAdd", id, { text: "x", tags: new Array(21).fill("t") });
      await h.try("goalProgressAdd", id, 5);
      await h.try("goalProgressAdd", "nowhere", "x");
      await h.try("goalProgressAdd", id, { text: "x", confidence: 7 });
      await h.call("goalRead", id);
      await h.call("goalRead", sub.id ?? sub, { progressLimit: 1 });
      await h.try("goalLetterRead", id, "2026-01-02");
      await h.try("goalLetterRead", id, "yesterday");
      await h.try("goalLetterRead", id, "2026-01-02", false);
      await h.try("goalLetterRead", "nowhere", "2026-01-02");
      await h.call("goalLeads");
      await h.call("goalLeads", bot.id, true);
      await h.try("goalLeads", "nobody");
      await h.try("goalLeadRespond", bot.id, "lead1", "convert");
      await h.try("goalLeadRespond", bot.id, "lead1", "dismiss");
      await h.try("goalLeadRespond", bot.id, "lead1", "maybe");
      await h.try("goalLeadRespond", "", "lead1", "dismiss");
      await h.try("goalLeadRespond", "nobody", "lead1", "dismiss");
      await h.part("board", (board) => board.length >= 3 && board.some((card) => card.progressCount === 3));
      h.keep("board", h.parts.board);
      h.keep("files", await h.raw("goalRead", id).then((read) => ({ keys: Object.keys(read).sort() })));
    },
  },
  {
    name: "workflows: made, run, approved, paused and moved",
    model: (text) => (/title/i.test(text) ? "A title" : "Agent says: " + text.slice(0, 40)),
    async run(h) {
      const { bot } = await start(h);
      const runs = () => h.parts.workflowRuns ?? [];
      const settled = (id, what = "completed") => h.until(() => runs().find((run) => run.id === id && run.status === what), "run " + what, 30000).catch((error) => {
        h.keep("run that did not settle", runs().find((run) => run.id === id));
        throw error;
      });
      const branch = {
        name: "Branch test",
        nodes: [
          { id: "t1", kind: "trigger", triggerKind: "manual", label: "Manual", config: { inputs: [{ name: "priority", required: true }] } },
          { id: "c1", kind: "condition", label: "Is urgent?", config: { expression: "priority = urgent" } },
          { id: "o_yes", kind: "output", label: "Urgent feed", config: { destination: "feed", title: "URGENT {{item}}", template: "Go now" } },
          { id: "o_no", kind: "output", label: "Normal idea", config: { destination: "idea", title: "Later {{item}}", template: "Backlog" } },
        ],
        edges: [
          { id: "e1", from: "t1", to: "c1", branch: "default" },
          { id: "e2", from: "c1", to: "o_yes", branch: "yes" },
          { id: "e3", from: "c1", to: "o_no", branch: "no" },
        ],
      };
      const flow = await h.call("workflowCreate", branch);
      await h.try("workflowCreate", {});
      await h.try("workflowCreate", { name: "" });
      await h.try("workflowCreate", { name: "No nodes", nodes: [], edges: [] });
      await h.try("workflowCreate", "text");
      await h.try("workflowCreate", { name: "Bad edge", nodes: branch.nodes, edges: [{ id: "x", from: "t1", to: "ghost" }] });
      await h.try("workflowCreate", { name: "Bad condition", nodes: [{ id: "t1", kind: "trigger", triggerKind: "manual", config: {} }, { id: "c", kind: "condition", config: { expression: "" } }], edges: [{ id: "e", from: "t1", to: "c" }] });
      await h.try("workflowCreate", { name: "Bad schedule", nodes: [{ id: "t1", kind: "trigger", triggerKind: "schedule", config: { cadence: "custom", cron: "nope" } }], edges: [] });
      await h.try("workflowCreate", { name: "n".repeat(300), nodes: branch.nodes.slice(0, 1), edges: [] });
      await h.try("workflowRun", flow.id, { inputs: {} });
      const yes = await h.call("workflowRun", flow.id, { inputs: { priority: "urgent", item: "DB outage" } });
      await settled(yes.id);
      const no = await h.call("workflowRun", flow.id, { inputs: { priority: "low", item: "Refactor" } });
      await settled(no.id);
      await h.try("workflowRun", "missing");
      await h.try("workflowRun", flow.id, { triggerNodeId: "ghost", inputs: { priority: "x" } });
      await h.part("workflowRuns", (list) => list.length >= 2);
      await h.part("board", (board) => board.some((card) => card.title === "URGENT DB outage"), (board) => board.filter((card) => card.kind === "feed" || card.kind === "idea"));
      // Approvals.
      const gate = await h.call("workflowCreate", {
        name: "Approval gate",
        nodes: [
          { id: "t1", kind: "trigger", triggerKind: "manual", label: "Manual", config: {} },
          { id: "ap1", kind: "approval", label: "Approve deploy?", config: { message: "Ship {{release}}?", noteField: "reviewer_note" } },
          { id: "o_ok", kind: "output", label: "Approved post", config: { destination: "feed", title: "Shipped {{release}}", template: "Note: {{reviewer_note}}" } },
          { id: "o_no", kind: "output", label: "Rejected post", config: { destination: "feed", title: "Held {{release}}", template: "Reason: {{reviewer_note}}" } },
        ],
        edges: [
          { id: "e1", from: "t1", to: "ap1" },
          { id: "e2", from: "ap1", to: "o_ok", branch: "approved" },
          { id: "e3", from: "ap1", to: "o_no", branch: "rejected" },
        ],
      });
      const one = await h.call("workflowRun", gate.id, { inputs: { release: "v2.0" } });
      await settled(one.id, "waiting_approval");
      await h.try("workflowRespondApproval", one.id, "ap1", "maybe");
      await h.try("workflowRespondApproval", one.id, "ghost", "approved");
      await h.try("workflowRespondApproval", "missing", "ap1", "approved");
      await h.call("workflowRespondApproval", one.id, "ap1", "approved", "LGTM");
      await settled(one.id);
      await h.try("workflowRespondApproval", one.id, "ap1", "approved", "again");
      const two = await h.call("workflowRun", gate.id, { inputs: { release: "v2.1" } });
      await settled(two.id, "waiting_approval");
      await h.call("workflowRespondApproval", two.id, null, "rejected", "Not ready");
      await settled(two.id);
      const three = await h.call("workflowRun", gate.id, { inputs: { release: "v2.2" } });
      await settled(three.id, "waiting_approval");
      await h.call("workflowCancelRun", three.id);
      await h.try("workflowCancelRun", three.id);
      await h.try("workflowCancelRun", "missing");
      await h.try("workflowRetryRun", three.id);
      await h.try("workflowRetryRun", "missing");
      await h.try("workflowRetryRun", yes.id, "ghost");
      const retried = await h.try("workflowRetryRun", yes.id, "c1");
      if (retried?.id) await settled(retried.id);
      // A bot's step.
      const agent = await h.call("workflowCreate", {
        name: "Ask Ada",
        nodes: [
          { id: "t1", kind: "trigger", triggerKind: "manual", label: "Go", config: {} },
          { id: "a1", kind: "agent", label: "Ask", config: { botId: bot.id, prompt: "Say hello to {{who}}" } },
          { id: "o1", kind: "output", label: "Post", config: { destination: "feed", title: "Said", template: "{{agent_reply}}" } },
        ],
        edges: [{ id: "e1", from: "t1", to: "a1" }, { id: "e2", from: "a1", to: "o1" }],
      });
      const asked = await h.call("workflowRun", agent.id, { inputs: { who: "Bo" } });
      await settled(asked.id);
      // Naming the workflow's new chat runs alongside the agent. Either request can arrive first.
      const naming = one => one.last.startsWith("<conversation>") && one.last.endsWith("Reply with the title.");
      await h.until(() => h.model.asked.some(naming), "the workflow chat title request", 30000);
      h.keep("asked", h.model.asked.map(one => one.last).sort());
      // A webhook trigger and its secret.
      const hook = await h.call("workflowCreate", {
        name: "On hook",
        nodes: [
          { id: "t1", kind: "trigger", triggerKind: "webhook", label: "Hook", config: { fields: [{ name: "msg", type: "string" }] } },
          { id: "o1", kind: "output", label: "Post", config: { destination: "feed", title: "Hook {{msg}}", template: "x" } },
        ],
        edges: [{ id: "e1", from: "t1", to: "o1" }],
      });
      await h.try("workflowRotateWebhookSecret", hook.id, "t1");
      await h.try("workflowRotateWebhookSecret", hook.id, "o1");
      await h.try("workflowRotateWebhookSecret", "missing", "t1");
      await h.try("workflowSetWebhookSecret", hook.id, "t1", "short");
      await h.call("workflowSetWebhookSecret", hook.id, "t1", "a-long-enough-secret-value-123456");
      await h.try("workflowSetWebhookSecret", hook.id, "t1", "x".repeat(600));
      await h.try("workflowSetWebhookSecret", hook.id, "ghost", "a-long-enough-secret-value-123456");
      await h.try("workflowSetWebhookSecret", "missing", "t1", "a-long-enough-secret-value-123456");
      // Pause, resume, change, move, remove.
      await h.call("workflowPause", flow.id);
      await h.call("workflowPause", flow.id);
      await h.call("workflowResume", flow.id);
      await h.try("workflowPause", "missing");
      await h.try("workflowResume", "missing");
      await h.call("workflowUpdate", flow.id, { name: "Branch renamed" });
      await h.try("workflowUpdate", flow.id, { name: "" });
      await h.try("workflowUpdate", flow.id, { nodes: [] });
      await h.try("workflowUpdate", "missing", { name: "x" });
      await h.try("workflowUpdate", flow.id);
      const text = await h.call("workflowExportText", flow.id);
      await h.try("workflowExportText", "missing");
      const imported = await h.call("workflowImportText", text, {});
      await h.try("workflowImportText", "not json");
      await h.try("workflowImportText", "{}");
      await h.try("workflowImportText", JSON.stringify({ schema: 99 }));
      await h.call("workflowImportText", await h.raw("workflowExportText", agent.id), { Ada: bot.id });
      await h.call("workflowCredentialChoices", {});
      await h.try("workflowCredentialChoices");
      await h.call("workflowsList");
      await h.call("workflowDelete", imported.workflow.id);
      await h.try("workflowDelete", imported.workflow.id);
      await h.try("workflowDelete", "missing");
      // Waits for the phone's copy to have both imports and the removal: under load it lags.
      const named = (list, name) => list.filter((one) => one.name === name).length;
      await h.part("workflows", (list) => named(list, "Ask Ada") === 2 && named(list, "Branch renamed") === 1);
      h.keep("workflows", h.parts.workflows);
      h.keep("runs", h.parts.workflowRuns);
    },
    ignore: {
      "workflowRotateWebhookSecret.ok.secret": "a made-up secret",
      "workflows.*routeId": "an unguessable route id",
      "workflowCreate.*routeId": "an unguessable route id",
      "workflow(?:Rotate|Set)WebhookSecret.ok.routeId": "an unguessable route id",
    },
  },
  {
    name: "channels: made switched off, policies and refusals",
    async run(h) {
      const { bot } = await start(h);
      // (Every connection is made switched off: a started one would call out to its service.)
      const secret = "parity-token-1234567890";
      await h.call("channelsList");
      await h.call("channelRemoteBots");
      await h.try("channelAdd", {});
      await h.try("channelAdd", { kind: "carrier-pigeon" });
      await h.try("channelAdd", { kind: "telegram", enabled: false });
      await h.try("channelAdd", { kind: "slack", enabled: false, secrets: { botToken: secret } });
      await h.try("channelAdd", { kind: "telegram", enabled: false, transport: "smoke", secrets: { botToken: secret } });
      await h.try("channelAdd", { kind: "telegram", enabled: false, botId: "nobody", secrets: { botToken: secret } });
      await h.try("channelAdd", { kind: "telegram", enabled: false, botHostId: "elsewhere", secrets: { botToken: secret } });
      await h.try("channelAdd", { kind: "imessage", enabled: false, transport: "imsg_node" });
      const tg = await h.call("channelAdd", { kind: "telegram", label: "Parity Telegram", enabled: false, botId: bot.id, secrets: { botToken: secret } });
      const dc = await h.call("channelAdd", { kind: "discord", enabled: false, secrets: { botToken: secret + "-d" } });
      const sl = await h.call("channelAdd", { kind: "slack", label: "L".repeat(120), enabled: false, secrets: { appToken: "xapp-" + secret, botToken: "xoxb-" + secret }, policy: { dm: "allowlist", groups: { mode: "all" } } });
      await h.call("channelAdd", { kind: "imessage", enabled: false, label: "Mine" });
      await h.call("channelsList");
      await h.part("channels", (list) => list.length >= 4);
      h.keep("channels part", h.parts.channels);
      await h.call("channelUpdate", tg.id, { label: "Renamed" });
      await h.call("channelUpdate", tg.id, { policy: { dmPolicy: "allowlist", allowlist: [{ senderId: "42", display: "Ann" }], groupMode: "all", toolProfile: "standard", limits: { perSenderPerMinute: 3, dailyTurns: 20 } } });
      await h.call("channelUpdate", tg.id, { policy: { dmPolicy: "bogus", toolProfile: "wild", limits: { dailyTurns: -5 } } });
      await h.call("channelUpdate", tg.id, { policy: "no" });
      await h.try("channelUpdate", tg.id, { botId: "nobody" });
      await h.try("channelUpdate", "missing", { label: "x" });
      await h.try("channelUpdate", tg.id);
      await h.call("channelUpdate", tg.id, { secrets: { botToken: "other-" + secret }, enabled: false });
      await h.call("channelUpdate", tg.id, { botId: bot.id });
      await h.call("channelBind", dc.id, bot.id);
      await h.try("channelBind", dc.id, "nobody");
      await h.try("channelBind", dc.id, "");
      await h.try("channelBind", dc.id, bot.id, { botHostId: "elsewhere" });
      await h.try("channelBind", "missing", bot.id);
      await h.call("channelSetPolicy", dc.id, { dmPolicy: "open", groups: { mode: "mention" } });
      await h.call("channelSetPolicy", dc.id, { limits: { perSenderPerMinute: 9 } });
      await h.call("channelSetPolicy", dc.id, {});
      await h.call("channelSetPolicy", dc.id, { dmPolicy: "off", allowlist: [{ senderId: "7" }, { senderId: "7" }, {}] });
      await h.try("channelSetPolicy", "missing", {});
      await h.call("channelPause", dc.id);
      await h.call("channelPause", dc.id);
      await h.try("channelPause", "missing");
      await h.try("channelResume", "missing");
      await h.try("channelTest", "missing");
      await h.call("channelPairList");
      await h.call("channelPairList", dc.id);
      await h.call("channelPairList", "missing");
      await h.try("channelPairApprove", "");
      await h.try("channelPairApprove", "ABC123");
      await h.try("channelPairApprove", "ABC123", dc.id);
      await h.try("channelPairApprove", "ABC123", "missing");
      await h.try("channelPairDeny", "");
      await h.try("channelPairDeny", "abc123");
      await h.call("channelLogs");
      await h.call("channelLogs", tg.id, { limit: 5 });
      await h.call("channelLogs", tg.id, { limit: 5000 });
      await h.call("channelLogs", null, { limit: 0 });
      await h.try("channelLogs", "missing");
      await h.call("channelNotifyDestinations");
      await h.call("channelNotifyDestinations", tg.id);
      await h.try("channelNotifyDestinations", "missing");
      await h.call("channelRemove", sl.id);
      await h.try("channelRemove", sl.id);
      await h.part("channels", (list) => list.length === 3);
      h.keep("channels at the end", h.parts.channels);
      h.keep("settings secrets", JSON.stringify(h.parts).includes(secret));
    },
  },
  {
    name: "proactive agent, feed brief, upkeep and background sync",
    async run(h) {
      const { bot, chat } = await start(h);
      // The settings of a bot's Proactive agent; it stays not set up, so it never wakes.
      await h.call("setBotProactive", bot.id, { enabled: true, every: 60, maxPerDay: 3, watch: ["runs", "tasks"], deliver: "feed" });
      await h.call("setBotProactive", bot.id, { sweepHours: 0, activeHours: { enabled: true, from: "08:00", to: "20:00", days: [1, 2, 3, 4, 5] } });
      await h.try("setBotProactive", bot.id, { every: 7 });
      await h.try("setBotProactive", bot.id, { sweepHours: 5 });
      await h.try("setBotProactive", bot.id, { maxPerDay: 4 });
      await h.try("setBotProactive", bot.id, { deliver: "email" });
      await h.try("setBotProactive", bot.id, { watch: ["everything"] });
      await h.try("setBotProactive", bot.id, { watch: "runs" });
      await h.try("setBotProactive", bot.id, { instructions: "x".repeat(2001) });
      await h.try("setBotProactive", bot.id, { enabled: "yes" });
      await h.try("setBotProactive", bot.id, { colour: "red" });
      await h.try("setBotProactive", bot.id, { pausedBy: "someone" });
      await h.try("setBotProactive", bot.id, { activeHours: { enabled: true, from: "25:00", to: "26:00" } });
      await h.try("setBotProactive", bot.id, { activeHours: { enabled: true, from: "08:00", to: "08:00" } });
      await h.try("setBotProactive", bot.id, { activeHours: { enabled: true, from: "08:00", to: "09:00", days: [] } });
      await h.try("setBotProactive", bot.id, { activeHours: { enabled: true, from: "08:00", to: "09:00", days: [7] } });
      await h.try("setBotProactive", bot.id, { activeHours: "always" });
      await h.try("setBotProactive", bot.id, { people: { owner: { on: false, notify: false } } });
      await h.try("setBotProactive", bot.id, { people: { owner: { on: "maybe" } } });
      await h.try("setBotProactive", bot.id, { people: { owner: { loud: true } } });
      await h.try("setBotProactive", bot.id, { people: [] });
      await h.try("setBotProactive", bot.id, { instructions: "Tell me about the garden." });
      await h.try("setBotProactive", bot.id, { enabled: false, pausedBy: "owner" });
      await h.try("setBotProactive", "nobody", { enabled: true });
      await h.try("setBotProactive", bot.id, "text");
      await h.sleep(1500);
      await h.part("proactive", (value) => value.bots?.[bot.id]?.every === 60 && value.bots[bot.id].enabled === true && value.bots[bot.id].instructions !== "");
      await h.try("setBotProactive", bot.id, null);
      await h.try("setBotProactive", bot.id, { enabled: true });
      await h.part("proactive", (value) => value.bots?.[bot.id]?.every === 30 && value.bots[bot.id].enabled === true);
      await h.call("setProactiveChatMode", "new");
      await h.call("setProactiveChatMode", "main");
      await h.try("setProactiveChatMode", "both");
      await h.try("setProactiveChatMode");
      await h.call("proactiveTraces", bot.id);
      await h.call("proactiveTraces", bot.id, { limit: 5 });
      await h.try("proactiveTraces", bot.id, { limit: "many" });
      await h.try("proactiveTraces", "nobody");
      await h.try("proactiveTrace", bot.id, "run-1");
      await h.try("proactiveTrace", "nobody", "run-1");
      await h.try("proactiveTrace", bot.id);
      await h.try("proactiveAct", bot.id, "run-1", "take");
      await h.try("proactiveAct", bot.id, "run-1", "later");
      await h.try("proactiveAct", bot.id, "run-1", "shrug");
      await h.try("proactiveAct", "nobody", "run-1", "take");
      // The Feed brief.
      await h.call("feedBrief");
      await h.call("setFeedBrief", "More about gardens, less about news.");
      await h.call("feedBrief");
      await h.try("setFeedBrief", "x".repeat(5000));
      await h.try("setFeedBrief", 5);
      await h.try("setFeedBrief");
      await h.call("setFeedBrief", "");
      await h.call("feedBrief");
      // Upkeep.
      await h.call("upkeepRuns");
      await h.call("upkeepRuns", bot.id);
      await h.call("upkeepRuns", bot.id, 5);
      await h.try("upkeepRuns", bot.id, 0);
      await h.try("upkeepRuns", bot.id, 201);
      await h.try("upkeepRuns", bot.id, 1.5);
      await h.try("upkeepRuns", "nobody");
      await h.try("upkeepUndo", "promote-1");
      await h.try("upkeepUndo", "");
      await h.try("upkeepUndo");
      await h.try("upkeepUndo", "promote-1", "maybe-1");
      await h.call("upkeepStop");
      await h.call("upkeepStop", bot.id);
      await h.try("upkeepStop", "nobody");
      // Background sync, as far as it needs no account.
      await h.try("setBackgroundSync", "mac", "imessage", "deny");
      await h.try("setBackgroundSync", "mac", "mail", "allow");
      await h.try("setBackgroundSync", "mac", "calendar", "deny");
      await h.try("setBackgroundSync", "mac", "mail", "sometimes");
      await h.try("setBackgroundSync", "composio", "gmail", "deny");
      await h.try("setBackgroundSync", "composio", "", "deny");
      await h.try("setBackgroundSync", "mcp", "", "deny");
      await h.try("setBackgroundSync", "mcp", "nowhere", "deny");
      await h.try("setBackgroundSync", "carrier", "x", "deny");
      await h.try("setBackgroundSync", { kind: "composio", slug: "slack", value: "allow" });
      await h.try("setBackgroundSync");
      await h.sleep(1500);
      await h.part("settings", () => true, (settings) => ({ backgroundSync: settings.backgroundSync, proactive: settings.proactive }));
    },
  },
  {
    name: "routines: changed, run, copied, paused and removed",
    model: (text) => (/title/i.test(text) ? "A routine" : "Routine done."),
    async run(h) {
      const { bot } = await start(h);
      const made = await h.call("createRoutine", { botId: bot.id, name: "Morning", prompt: "Say good morning.", cadence: { kind: "daily", time: "07:30" }, timezone: "UTC", deliver: { to: "none" } });
      const id = made?.id ?? made?.chatId ?? made;
      await h.call("routineToolScopes");
      await h.call("routineToolScopes", id);
      await h.try("routineToolScopes", "missing");
      await h.try("routineToolScopes", 12);
      await h.call("setRoutineToolScope", id, "mcp:nowhere", "read");
      await h.try("setRoutineToolScope", id, "nowhere", "sideways");
      await h.try("setRoutineToolScope", id, "", "read");
      await h.try("setRoutineToolScope", "missing", "mcp:nowhere", "read");
      await h.call("setRoutineToolScope", id, "mcp:nowhere", null);
      await h.call("routineToolScopes", id);
      await h.call("updateRoutine", id, { name: "Early", prompt: "Say good early morning.", cadence: { kind: "weekdays", time: "06:45" } });
      await h.try("updateRoutine", id, { name: "" });
      await h.try("updateRoutine", id, { cadence: { kind: "daily", time: "99:99" } });
      await h.try("updateRoutine", id, { prompt: "p".repeat(4001) });
      await h.try("updateRoutine", "missing", { name: "Nope" });
      await h.call("setRoutineEnabled", id, false);
      await h.try("setRoutineEnabled", id, false);
      await h.try("setRoutineEnabled", "missing", true);
      await h.call("setRoutineEnabled", id, true);
      await h.call("runRoutine", id);
      await h.try("runRoutine", "missing");
      await h.until(async () => {
        const held = await h.raw("routineRuns", id);
        return held?.runs?.length > 0 && !["Working", "Queued"].includes(held.runs[0].status);
      }, "the routine run", 60000);
      await h.sleep(1000);
      const ran = h.parts.runs?.find((one) => one.chatId === id);
      h.keep("the run", ran && { status: ran.status, trigger: ran.trigger, model: ran.model, ending: ran.ending });
      const runs = await h.call("routineRuns", id);
      await h.call("routineRuns", id, 1);
      await h.try("routineRuns", "missing");
      await h.try("routineRuns");
      const run = runs?.runs?.[0];
      if (run?.id) await h.call("routineRunDetail", id, run.id);
      await h.try("routineRunDetail", id, "missing");
      await h.try("routineRunDetail", "missing", "missing");
      const copy = await h.call("duplicateRoutine", id, bot.id);
      await h.try("duplicateRoutine", "missing", bot.id);
      await h.try("duplicateRoutine", id, "nobody");
      await h.part("chats", (chats) => chats.filter((chat) => chat.schedules?.some?.((one) => one.routine)).length >= 2);
      h.keep("routines", h.parts.chats.filter((chat) => chat.schedules?.some?.((one) => one.routine)).map((chat) => ({ title: chat.title, schedules: chat.schedules })).sort((a, b) => a.title.localeCompare(b.title)));
      await h.try("changeSchedule", id, id, "pause");
      await h.try("changeSchedule", id, "missing", "resume");
      await h.try("changeSchedule", "missing", "missing", "delete");
      const copyId = copy?.id ?? copy?.chatId ?? copy;
      await h.call("deleteRoutine", copyId);
      await h.try("deleteRoutine", copyId);
      await h.try("deleteRoutine", "missing");
      await h.call("deleteRoutine", id);
    },
  },
  {
    name: "spaces: asked, a new panel, the side pane and connector scopes",
    model: (text) => (/title/i.test(text) ? "About a space" : "Fine."),
    async run(h) {
      const { bot, chat } = await start(h);
      const space = await h.call("spaces.create", { name: "Kitchen" });
      const asked = await h.call("spaces.ask", { spaceId: space, botId: bot.id, text: "What is in this space?" });
      await h.try("spaces.ask", { spaceId: space, botId: bot.id, text: "   " });
      await h.try("spaces.ask", { spaceId: space, botId: "nobody", text: "Hello" });
      await h.try("spaces.ask", { spaceId: "s_missing0000", botId: bot.id, text: "Hello" });
      await h.try("spaces.ask", { spaceId: space, botId: bot.id, text: "Hello", panelId: "p_missing" });
      await h.try("spaces.ask", { spaceId: space, botId: bot.id, text: "x".repeat(32001) });
      await h.try("spaces.ask", {});
      await h.try("spaces.ask");
      await h.idle(asked.chatId);
      const made = await h.call("spaces.newPanel", { spaceId: space, botId: bot.id, prompt: "A list of spices", start: "checklist" });
      await h.idle(made.chatId);
      const again = await h.try("spaces.newPanel", { spaceId: space, botId: bot.id, prompt: "Every morning", refresh: { cron: "0 7 * * *", timezone: "Europe/London" } });
      if (again?.chatId) await h.idle(again.chatId);
      await h.try("spaces.newPanel", { spaceId: space, botId: bot.id, prompt: "p".repeat(4001) });
      await h.try("spaces.newPanel", { spaceId: space, botId: bot.id, prompt: "x", start: "nonsense" });
      await h.try("spaces.newPanel", { spaceId: space, botId: bot.id, prompt: "x", refresh: { cron: "0 7 * *", timezone: "UTC" } });
      await h.try("spaces.newPanel", { spaceId: space, botId: bot.id, prompt: "x", refresh: { cron: "0 7 * * *", timezone: "Nowhere/Land" } });
      await h.try("spaces.newPanel", { spaceId: space, botId: bot.id, prompt: "x", projectId: "missing" });
      await h.try("spaces.newPanel", { botId: bot.id, prompt: "x" });
      await h.try("spaces.newPanel");
      await h.sleep(1000);
      h.keep("chats about the space", h.parts.chats.map((one) => ({ title: one.title, spaceId: one.spaceId, panelRoutine: one.panelRoutine, panelId: one.panelId, aboutPanelId: one.aboutPanelId })).sort((a, b) => a.title.localeCompare(b.title)));
      // The side pane of a chat no bot has shown anything in.
      await h.call("sidePane", chat.id, "closed");
      await h.call("sidePane", chat.id, "opened");
      await h.try("sidePane", chat.id, "sideways");
      await h.try("sidePane", "missing", "closed");
      await h.try("sidePane", chat.id, "select", "missing");
      await h.try("sidePane", chat.id, "select", null);
      await h.try("sidePane", chat.id, "pin", "missing");
      await h.try("sidePane", chat.id, "remove", "missing");
      await h.try("sidePane", chat.id);
      // Which connectors the space lets its bots use.
      await h.call("spaceToolScopes");
      await h.call("spaceToolScopes", space);
      await h.try("spaceToolScopes", "s_missing0000");
      await h.try("spaceToolScopes", 3);
      await h.call("setSpaceToolScope", space, "mcp:nowhere", "read");
      await h.call("setSpaceToolScope", space, "composio:gmail", "OFF");
      await h.try("setSpaceToolScope", space, "mcp:nowhere", "sideways");
      await h.try("setSpaceToolScope", space, "nowhere", "read");
      await h.try("setSpaceToolScope", space, "", "read");
      await h.try("setSpaceToolScope", "s_missing0000", "mcp:nowhere", "read");
      await h.try("setSpaceToolScope", space, "mcp:nowhere");
      await h.call("spaceToolScopes", space);
      await h.call("setSpaceToolScope", space, "mcp:nowhere", null);
      await h.call("spaceToolScopes", space);
    },
  },
  {
    name: "spaces: shared, arranged and looked at, by the owner and a member",
    model: () => "Fine.",
    run: scene(async (h) => {
      const { bot } = await start(h);
      const space = await h.call("spaces.create", { name: "Trip" });
      const other = await h.call("spaces.create", { name: "Private" });
      await own(h, "link.spaces.share", space, { access: "everyone" });
      await own(h, "link.spaces.share", space, { access: "members", grants: [] });
      await own(h, "link.spaces.share", space, { access: "members", grants: [{ id: "nobody", can: "edit" }] });
      await own(h, "link.spaces.share", space, { access: "sideways" });
      await own(h, "link.spaces.share", space, { access: "link" });
      await own(h, "link.spaces.share", "s_missing0000", { access: "private" });
      await own(h, "link.spaces.share", space);
      await own(h, "link.spaces.newLink", space);
      await own(h, "link.spaces.newLink", "s_missing0000");
      await own(h, "link.spaces.arrange", { order: [other, space, "nope"], pinned: [space], pinOrder: ["space:" + space, "bad key!"] });
      await own(h, "link.spaces.arrange", { pinOrder: null });
      await own(h, "link.spaces.arrange", null);
      await own(h, "link.spaces.seen", space);
      await own(h, "link.spaces.seen", space, "p_missing");
      await own(h, "link.spaces.seen", "s_missing0000");
      await own(h, "link.spaces.notify", space, "daily");
      await own(h, "link.spaces.notify", space, "all");
      await own(h, "link.spaces.notify", space, "sometimes");
      await own(h, "link.spaces.notify", "s_missing0000", "off");
      await own(h, "link.spaces.here", space);
      await own(h, "link.spaces.here", space, "p_missing");
      await own(h, "link.spaces.here", "s_missing0000");
      await own(h, "link.spaces.here", null);
      await h.try("link.spaces.share", space, { access: "everyone" });
      await h.try("link.spaces.arrange", { order: [space] });
      const invite = await h.call("link.team.createInvite", { maxUses: 5 });
      h.known["<code>"] = invite.code;
      const bo = await memberPhone(h, invite, "Bo");
      await h.call("link.team.saveGroup", { id: "g_admins", name: "Admins", roleId: "r_admin" });
      const cy = await memberPhone(h, invite, "Cy", { group: "g_admins" });
      await own(h, "link.spaces.share", space, { access: "private" });
      await own(h, "link.spaces.share", other, { access: "private" });
      for (const phone of [bo, cy]) {
        await phone.try("spaces.read", space);
        await phone.try("spaces.rename", space, "Theirs");
        await phone.try("spaces.ask", { spaceId: space, botId: bot.id, text: "Hello" });
        await phone.try("spaces.remove", space);
      }
      await own(h, "link.spaces.share", space, { access: "everyone" });
      for (const phone of [bo, cy]) {
        await phone.try("spaces.read", space);
        await phone.try("spaces.rename", space, phone.name + " trip");
        await phone.try("link.spaces.seen", space);
        await phone.try("link.spaces.notify", space, "daily");
        await phone.try("link.spaces.here", space);
        await phone.try("link.spaces.arrange", { order: [space] });
        await phone.try("link.spaces.share", space, { access: "private" });
        await phone.try("spaceToolScopes", space);
        await phone.try("link.spaces.here", null);
        await phone.try("spaces.create", { name: "Mine of " + phone.name });
      }
      await h.sleep(1500);
      for (const phone of [bo, cy]) await phone.keepParts("spaces", ["spaces"]);
      await h.part("spaces", () => true);
    }),
  },
  {
    name: "cards: a surface's actions, data and functions, and a view's answers",
    model: (text, body) => {
      if (/Reply with the title/.test(text)) return "Cards";
      if (/Make the panel/.test(text)) return resultOf(body) === null ? { tools: [{ name: "botkins_tool_call", arguments: { name: "today_publish", args: PANEL } }] } : "Made the panel.";
      if (/Make a card/.test(text)) return resultOf(body) === null ? { tools: [{ name: "botkins_render_ui", arguments: { messages: [SURFACE] } }] } : "Here it is.";
      return "Noted.";
    },
    async run(h) {
      const { bot, chat } = await start(h);
      await h.turn(chat.id, "Make a card.");
      h.keep("render result", h.model.asked.map((one) => resultOf(one.body)).filter((one) => one !== null).at(-1));
      const messages = (await h.raw("link.messages", chat.id, 1e6, 200)).messages;
      h.keep("card message", messages.filter((one) => one.a2ui || one.surfaces || one.cards).map((one) => ({ role: one.role, a2ui: one.a2ui, surfaces: one.surfaces, cards: one.cards })));
      await h.call("chat.a2uiPatchData", chat.id, { surfaceId: "trip", path: "/done", value: ["pack"] });
      await h.try("chat.a2uiPatchData", chat.id, { surfaceId: "trip", patches: [{ path: "/count", value: 3 }, { path: "/done", value: [] }] });
      await h.try("chat.a2uiPatchData", chat.id, { surfaceId: "missing", path: "/done", value: 1 });
      await h.try("chat.a2uiPatchData", chat.id, { surfaceId: "trip", path: "nope", value: 1 });
      await h.try("chat.a2uiPatchData", chat.id, { surfaceId: "trip" });
      await h.try("chat.a2uiPatchData", chat.id, { surfaceId: "", path: "/x", value: 1 });
      await h.try("chat.a2uiPatchData", chat.id, { surfaceId: "trip", patches: [] });
      await h.try("chat.a2uiPatchData", "missing", { surfaceId: "trip", path: "/done", value: 1 });
      await h.try("chat.a2uiPatchData", chat.id);
      await h.try("chat.a2uiFunction", chat.id, { kind: "callAgentFunction", surfaceId: "trip", functionCallId: "f1", callFunction: { "@call": "computeSummary", args: { topic: "trip" } } });
      await h.sleep(1500);
      await h.idle(chat.id);
      await h.try("chat.a2uiFunction", chat.id, { kind: "rendererFunctionResponse", surfaceId: "trip", response: { functionCallId: "f2", value: 1 } });
      await h.try("chat.a2uiFunction", chat.id, { kind: "sideways" });
      await h.try("chat.a2uiFunction", chat.id, "x");
      await h.try("chat.a2uiAction", chat.id, { surfaceId: "missing", sourceComponentId: "go", name: "go" });
      await h.try("chat.a2uiAction", chat.id, { surfaceId: "trip", sourceComponentId: "", name: "go" });
      await h.try("chat.a2uiAction", chat.id, { surfaceId: "trip", sourceComponentId: "go", name: "" });
      await h.try("chat.a2uiAction", "missing", { surfaceId: "trip", sourceComponentId: "go", name: "go" });
      await h.try("chat.cardAction", chat.id, 0, "dispatch");
      await h.try("chat.cardAction", chat.id, "nope", "dismiss");
      await h.try("chat.cardAction", chat.id, 0, "sideways");
      await h.try("chat.cardAction", chat.id, "go", "a2ui", { surfaceId: "trip", sourceComponentId: "go", name: "nothing", timestamp: "2099-01-01T00:00:00.000Z" });
      await h.sleep(1500);
      await h.idle(chat.id);
      await h.try("chat.saveWidget", chat.id, "nope", { title: "W", size: "small", style: "coast", showNotes: true, showJoin: false, everyMinutes: 0, revision: 0 });
      await h.try("chat.saveWidget", chat.id, "nope", { remove: true, revision: 1 });
      await h.try("chat.saveWidget", chat.id, "nope", {});
      await h.try("chat.confirmRecipeWorkflow", chat.id, "a".repeat(32), true);
      await h.try("chat.confirmRecipeWorkflow", chat.id, "short", true);
      await h.try("chat.confirmRecipeWorkflow", chat.id, "a".repeat(32), "yes");
      // A press on a button starts a turn with what was pressed.
      await h.call("chat.a2uiAction", chat.id, { surfaceId: "trip", sourceComponentId: "go", name: "go", context: { n: 1 }, timestamp: "2099-01-01T00:00:00.000Z" });
      await h.idle(chat.id);
      await h.try("chat.a2uiAction", chat.id, { surfaceId: "trip", sourceComponentId: "go", name: "go", context: { n: 1 }, timestamp: "2099-01-01T00:00:00.000Z" });
      await h.idle(chat.id);
      await h.sleep(1000);
      h.keep("after the press", (await h.raw("link.messages", chat.id, 1e6, 200)).messages.map((one) => ({ role: one.role, text: one.text, a2ui: one.a2ui, surfaces: one.surfaces })));
      // A view a panel's html block makes: what it may ask of this computer's window.
      const made = await h.call("createChat", bot.id);
      await h.turn(made?.id ?? made, "Make the panel.");
      await h.part("spaces", (list) => list.some((one) => one.name === "Today"), (list) => list.length);
      const today = h.parts.spaces.find((one) => one.name === "Today");
      const frame = (await h.raw("spaces.read", today.id)).panels.flatMap((panel) => panel.blocks ?? []).map((block) => block.frame).find((one) => typeof one === "string");
      h.keep("frame", frame ? "there" : "missing");
      // What the phone asks of a view: its page, and the chat its answers go to.
      await h.call("link.frame.page", frame);
      await h.try("link.frame.chat", frame);
      for (const id of ["missing", "", 12, "f".repeat(100)]) {
        await h.try("link.frame.page", id);
        await h.try("link.frame.chat", id);
      }
      await own(h, "frameAnswer", frame, "");
      await own(h, "frameAnswer", frame, "/run it");
      await own(h, "frameAnswer", frame, "Three tomatoes");
      await own(h, "frameAnswer", frame, "Again, at once");
      await own(h, "frameAnswer", "missing", "Hello");
      await own(h, "frameOpenLink", frame, "ftp://example.invalid/x");
      await own(h, "frameOpenLink", frame, 12);
      await own(h, "frameOpenLink", "missing", "https://example.invalid");
    },
  },
  {
    name: "mcp views: a tool's view in a chat, and what the view may ask",
    model: (text, body) => {
      if (/Reply with the title/.test(text)) return "A view";
      if (!/Show the view/.test(text) || resultOf(body) !== null) return "Done.";
      const show = (body.tools ?? []).map((tool) => tool.function.name).find((name) => /show$/.test(name) && /views/.test(name));
      return { tools: [show ? { name: show, arguments: { title: "Garden" } } : { name: "botkins_tool_call", arguments: { name: "views__show", args: { title: "Garden" } } }] };
    },
    async run(h) {
      const { bot, chat } = await start(h);
      await h.call("importMcpServers", JSON.stringify({ mcpServers: { views: { command: process.execPath, args: [VIEW_SERVER] } } }), { bots: "all" });
      // A server is looked at during a bot's first turn, and its views are routed from the next one.
      await h.turn(chat.id, "Hello");
      await h.sleep(5000);
      const second = await h.call("createChat", bot.id);
      const id = second?.id ?? second;
      await h.turn(id, "Show the view");
      await h.sleep(1000);
      h.keep("offered", h.model.asked.map((one) => (one.body.tools ?? []).map((tool) => tool.function.name).filter((name) => /views|show|bump/.test(name))).filter((list) => list.length).at(-1) ?? []);
      h.keep("results", h.model.asked.map((one) => resultOf(one.body)).filter((one) => one !== null).at(-1) ?? null);
      const page = await h.raw("link.messages", id, 1e6, 200);
      const run = [...(page.runs ?? []), ...(h.parts.runs ?? [])].find((one) => one.chatId === id && one.mcpApps?.length);
      const card = run?.mcpApps?.[0];
      h.keep("card", card ?? Object.keys(page));
      const cardId = card?.id ?? "missing";
      await h.try("mcpApps.view", id, cardId);
      await h.try("mcpApps.view", id, cardId, { html: true });
      await h.try("mcpApps.view", id, "missing");
      await h.try("mcpApps.view", "missing", cardId);
      await h.try("mcpApps.view", id, "../x");
      await h.try("mcpApps.view", id);
      await h.try("mcpApps.callTool", id, cardId, "bump", { n: 1 });
      await h.try("mcpApps.callTool", id, cardId, "change", {});
      await h.try("mcpApps.callTool", id, cardId, "hidden", {});
      await h.try("mcpApps.callTool", id, cardId, "nothing", {});
      await h.try("mcpApps.callTool", id, cardId, "", {});
      await h.try("mcpApps.callTool", id, cardId, "bump", "no");
      await h.try("mcpApps.callTool", id, "missing", "bump", {});
      await h.try("mcpApps.readResource", id, cardId, "ui://parity/data");
      await h.try("mcpApps.readResource", id, cardId, "ui://parity/view");
      await h.try("mcpApps.readResource", id, cardId, "ui://parity/none");
      await h.try("mcpApps.readResource", id, cardId, "");
      await h.try("mcpApps.readResource", id, cardId, "x".repeat(3000));
      await h.try("mcpApps.readResource", id, "missing", "ui://parity/data");
      await h.try("removeMcpServer", "views");
    },
  },
  {
    // Nothing here reaches the internet: every call that would fetch a marketplace is refused first.
    name: "market recipes: one's own drafts, and what a phone is refused before anything is fetched",
    model: () => "Fine.",
    run: scene(async (h) => {
      const { bot } = await start(h);
      const recipe = {
        format: "botkins.a2ui-recipe", schemaVersion: 1, protocolVersion: "1.0", minCatalogVersion: 3,
        id: "local/garden", version: "1.0.0", author: { id: "local", name: "You" },
        title: "Garden card", description: "What grew.", tags: ["garden"],
        dataSchema: { type: "object", properties: { line: { type: "string" } }, required: ["line"] },
        sampleData: { line: "Three tomatoes" },
        components: [{ id: "root", component: "Text", text: { "@path": "/line" } }],
      };
      const reviewed = await h.call("market.recipeDraftPreview", JSON.stringify(recipe));
      await h.try("market.recipeDraftPreview", "");
      await h.try("market.recipeDraftPreview", "{");
      await h.try("market.recipeDraftPreview", JSON.stringify({ ...recipe, id: "botkins/daily-brief" }));
      await h.try("market.recipeDraftPreview", "x".repeat(97 * 1024));
      await h.try("market.recipeDraftPreview", 4);
      await h.try("market.recipeDraftInstall", "draft_" + "a".repeat(32));
      await h.try("market.recipeDraftInstall", "short");
      await h.try("market.recipeDraftInstall", reviewed?.reviewToken ?? "missing", { nothing: 1 });
      await h.try("market.recipeDraftInstall", reviewed?.reviewToken ?? "missing", { ifMatch: "x" });
      await h.try("market.recipeDraftInstall", reviewed?.reviewToken ?? "missing", { usage: "When the garden is asked about", botIds: [bot.id] });
      await h.try("market.recipeDraftInstall", reviewed?.reviewToken ?? "missing");
      await h.try("market.recipeDraftExport", "local/garden");
      await h.try("market.recipeDraftExport", "daily-brief");
      await h.try("market.recipeDraftExport", "local/nothing");
      await h.try("market.recipeDraftExport", "not a recipe");
      await h.try("market.recipeDraftExport");
      await h.try("market.recipeUninstall", "local/garden");
      await h.try("market.recipeUninstall", "local/garden");
      await h.try("market.recipeUninstall", "botkins/nothing");
      await h.try("market.recipeUninstall", "Not An Id");
      // What would fetch is refused on its shape first: no recipe of the market is asked for here.
      await h.try("market.recipeList", { clientCatalogVersion: 0 });
      await h.try("market.recipeList", { clientCatalogVersion: 1001 });
      await h.try("market.recipePreview", "Not An Id");
      await h.try("market.recipePreview", "botkins/thing", "one point oh");
      await h.try("market.recipePreview", "botkins/thing", { version: "x" });
      await h.try("market.recipePreview", "botkins/thing", { clientCatalogVersion: 0 });
      await h.try("market.recipeInstall", "bad");
      await h.try("market.recipeInstall", "rvw_" + "a".repeat(20));
      await h.try("market.recipeInstall", "rvw_" + "a".repeat(20), { expectedHostId: "x".repeat(200) });
      await h.try("market.packPreview", "");
      await h.try("market.packPreview", "nothing");
      await h.try("market.packPreview", "pack@nomarket");
      await h.try("market.packInstall", "not-a-review");
      await h.try("market.packInstall", "not-a-review", { bots: "all" });
      await h.try("market.packInstall", "not-a-review", { commit: "nope" });
      // A person whose role can't read skills is refused the lists before anything is fetched.
      await h.call("link.team.saveRole", { id: "r_7A8B9C0D1E", name: "Chatter", perms: { agents: ["view", "chat"], today: [], skills: [], mcp: [], plugins: [], settings: [] }, bots: [bot.id], projects: [], pages: [], workflows: [] });
      await h.call("link.team.saveGroup", { id: "g_chatter", name: "Chatter", roleId: "r_7A8B9C0D1E" });
      const invite = await h.call("link.team.createInvite", { maxUses: 5 });
      h.known["<code>"] = invite.code;
      const bo = await memberPhone(h, invite, "Bo", { group: "g_chatter" });
      for (const [method, ...args] of [
        ["market.catalog"], ["market.recipeList"], ["market.recipePreview", "botkins/daily-brief"], ["market.packPreview", "pack@nomarket"],
        ["market.recipeDraftPreview", JSON.stringify(recipe)], ["market.recipeDraftExport", "daily-brief"], ["market.recipeUninstall", "local/garden"],
        ["market.packInstall", "x"], ["market.recipeInstall", "rvw_" + "a".repeat(20)],
      ]) await bo.try(method, ...args);
    }),
  },
  {
    name: "workflows and places: this window's files, and a phone's transitions",
    model: (text) => (/Reply with the title/.test(text) ? "A place" : "Seen."),
    run: scene(async (h) => {
      const { bot } = await start(h);
      const made = await h.call("createRoutine", { botId: bot.id, name: "At home", prompt: "Say welcome.", cadence: { kind: "geofence", label: "Home", event: "enter" }, timezone: "UTC", deliver: { to: "none" } });
      const id = made?.id ?? made;
      const phone = await ownerPhone(h, "Pocket", { name: "Pocket", platform: "ios", kind: "phone" });
      // Near now: an old event and one from the future are only marked stale.
      const at = Date.now() - 1000;
      await phone.try("link.device.geofence", { label: "Home", event: "enter", at });
      await phone.try("link.device.geofence", { label: "Home", event: "enter", at });
      await phone.try("link.device.geofence", { label: "Elsewhere", event: "enter", at: at + 1 });
      await phone.try("link.device.geofence", { label: "Home", event: "exit", at: at - 5000 });
      await phone.try("link.device.geofence", { label: "Home", event: "enter", at: at - 7 * 86_400_000 });
      await phone.try("link.device.geofence", { label: "Home", event: "enter", at: at + 86_400_000 });
      await phone.try("link.device.geofence", { label: "home", event: "exit", at: at + 2 });
      await phone.try("link.device.geofence", { label: "51.5074, -0.1278", event: "enter", at });
      await phone.try("link.device.geofence", { label: "12 Garden Road", event: "enter", at });
      await phone.try("link.device.geofence", { label: "x".repeat(65), event: "enter", at });
      await phone.try("link.device.geofence", { label: "Home", event: "sideways", at });
      await phone.try("link.device.geofence", { label: "Home", event: "enter", at: 0 });
      await phone.try("link.device.geofence", { label: "Home", event: "enter", at, lat: 1 });
      await phone.try("link.device.geofence", "Home");
      await phone.try("link.device.geofence");
      await phone.try("onGeofence", { label: "Home", event: "enter", at });
      await h.sleep(2000);
      await h.idle(id);
      await h.sleep(1000);
      h.keep("the runs", (await h.raw("routineRuns", id))?.runs.map((run) => ({ status: run.status, trigger: run.trigger })));
      // A workflow's file is picked in a dialog of this computer's window: without one it is refused.
      const workflow = await h.call("workflowCreate", { name: "Plain", nodes: [{ id: "t1", kind: "trigger", triggerKind: "manual", label: "Go" }, { id: "o1", kind: "output", label: "Say", config: { destination: "feed", title: "t", template: "x" } }], edges: [{ id: "e1", from: "t1", to: "o1" }] });
      const flow = workflow?.id ?? workflow?.workflow?.id ?? workflow;
      await own(h, "workflowExport", flow);
      await own(h, "workflowExport", "missing");
      await own(h, "workflowImport");
      await h.try("workflowExport", flow);
      await h.try("workflowImport");
    }),
  },
];
