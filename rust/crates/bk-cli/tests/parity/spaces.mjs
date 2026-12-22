// `spaces`, `panels`, `cards` and `goals`: what is shown, what a routine will be, the yes of a delete or a fast schedule.
const D = "\u001b[2J\u0007\u202e";
const refuse = { $error: { message: "The service says no.", code: "REFUSED" } };
const KEEP = new Set(["id", "kind", "status", "size", "type", "answer", "rating", "action", "chatId", "cadence", "at", "createdAt", "updatedAt", "nextAt", "date", "state", "versionId", "parentGoalId"]);
const dirtied = (value) => JSON.parse(JSON.stringify(value), (key, item) => (typeof item === "string" && !KEEP.has(key) ? item + D : item));
// (Times are far enough back that "how long ago" reads the same for both runs.)
const past = new Date(Date.now() - 3 * 86400000 - 3600000).toISOString();
const soon = "2027-03-05T09:00:00Z";

const routine = { meaning: "Every day at 09:00", enabled: true, timezone: "Europe/London", nextAt: soon, fastMinutes: 5, setBy: "Ann", prompt: "Look at the news.\n\tThen say it.\r\nAnd stop.\n" + "x\n".repeat(14) };
const blocks = [
  { type: "markdown", text: "# Title\nbody\n" + "line\n".repeat(20) },
  { type: "metric", label: "Open", value: 12, note: "today" },
  { type: "metric", label: "Closed", value: "3" },
  { type: "progress", label: "Done", value: 3, max: 10 },
  { type: "progress", label: "Done", value: 3.5, max: 10, note: "n" },
  { type: "list", items: ["a", { label: "b", value: 2 }, { value: null }, { other: 1 }, 5, null, true, "  spaced   out  ", "y".repeat(230)] },
  { type: "badges", items: [{ label: "x" }] },
  { type: "badges" },
  { type: "bars", label: "Bars", items: [{ label: "p", value: 1 }] },
  { type: "table", columns: ["a", "b"], rows: [["1", 2], ["z".repeat(70), null], "odd", { o: 1 }] },
  { type: "table", columns: ["only"] },
  { type: "html", place: "/x" },
  { type: "other", value: "q".repeat(300) },
  { value: 1 },
  null,
  "text block",
];
const panel = { id: "p1", title: "News", space: { id: "s1", name: "Today" }, bot: "Ada", size: "wide", hidden: false, refreshing: true, project: { name: "Site" }, revision: 4, updatedAt: past, createdBy: "Ann", routine, blocks, state: { list: [1, 2], done: true, text: "a" }, stateRev: 7, notes: [{ id: "n-abc", position: 1, by: "Ann", text: "first note " + "w".repeat(320) }, { id: "n-def", position: 2, by: "Bob", text: "second" }], last: { by: "Ada", label: "refreshed", at: past }, asks: ["why?", "how?"], views: 2, chatId: "c9", action: "earlier" };
const plain = { id: "p2", title: "Odd ;name", space: { id: "s1", name: "Today" }, bot: null, size: "small", hidden: true, revision: 1, blocks: [], notes: [], asks: [], views: 0, action: "later" };
const card = { id: "k1", kind: "idea", category: "health", status: "open", notToday: true, read: false, bot: "Ada", source: "Daily", space: { name: "Ideas" }, answer: "yes", rating: "down", reason: "Too frequent", body: "Walk more.\n\tDaily.\n" + "b\n".repeat(40), links: [{ title: "Read", url: "https://x.test" }], title: "Walk" };
const bare = { id: "k2", kind: "feed", status: "done", read: true, space: { name: "Feed" }, title: "Note", links: [], rating: "up" };
const space = { id: "s1", name: "Today", builtin: "today", mine: true, maker: "me", project: { name: "Site" }, panels: 2, routines: 1, views: 3, cards: { open: 1, total: 4 }, panelList: [panel, plain], cardList: [card, bare] };
const empty = { id: "s2", name: "My things", mine: false, maker: "Eve", panels: 0, routines: 0, views: 0, cards: { open: 0, total: 0 }, panelList: [], cardList: [] };
const many = { ...space, panels: 14, panelList: Array.from({ length: 14 }, (_, i) => ({ ...plain, title: "P" + i, routine: i % 2 ? routine : undefined })), cards: { open: 1, total: 1 } };

const cases = [];
const add = (name, argv, replies, more) => cases.push({ name, argv, replies, ...more });

// Spaces.
const s = (name, argv, replies, more) => add("spaces " + name, ["spaces", ...argv], replies, more);
s("list", ["list"], { "space.list": [space, empty] });
s("list json", ["list", "--json"], { "space.list": [space] });
s("list empty", ["list"], { "space.list": [] });
s("list dirty", ["list"], { "space.list": dirtied([space, empty]) });
s("list refused", ["list"], { "space.list": refuse });
s("show", ["show", "Today"], { "space.get": space });
s("show empty", ["show", "s2"], { "space.get": empty });
s("show json", ["show", "s2", "--json"], { "space.get": empty });
s("show dirty", ["show", "s1"], { "space.get": dirtied(space) });
s("show refused", ["show", "s1"], { "space.get": refuse });
s("show usage", ["show"], {});
s("add", ["add", "My", "things"], { "space.add": (args) => ({ id: "s9", name: args[0] }) });
s("add odd", ["add", "a;b\u0007"], { "space.add": (args) => ({ id: "s9", name: args[0] }) });
s("add usage", ["add"], {});
s("add refused", ["add", "x"], { "space.add": refuse });
s("rename", ["rename", "a", "New", "name"], { "space.rename": (args) => ({ name: args[1] }) });
s("rename usage", ["rename", "a"], {});
s("rename refused", ["rename", "a", "b"], { "space.rename": refuse });
s("remove cannot ask", ["remove", "s1"], { "space.get": space, "space.remove": { name: "Today", panels: 2, cards: 4 } });
s("remove yes", ["remove", "s1", "--yes"], { "space.get": space, "space.remove": { name: "Today", panels: 2, cards: 4 } });
s("remove empty", ["remove", "s2", "--yes"], { "space.get": empty, "space.remove": { name: "My things", panels: 0, cards: 0 } });
s("remove many", ["remove", "s1", "--yes", "--json"], { "space.get": many, "space.remove": { name: "Today", panels: 1, cards: 1 } });
s("remove dirty", ["remove", "s1", "--yes"], { "space.get": dirtied(many), "space.remove": dirtied({ name: "Today", panels: 14, cards: 1 }) });
s("remove refused", ["remove", "s1", "--yes"], { "space.get": space, "space.remove": refuse });
s("remove usage", ["remove"], {});
s("project", ["project", "a", "Site"], { "space.project": { name: "a", project: { name: "Site" } } });
s("project none", ["project", "a", "--none"], { "space.project": { name: "a" } });
s("project both", ["project", "a", "Site", "--none"], {});
s("project neither", ["project", "a"], {});
s("project usage", ["project"], {});
s("project dirty", ["project", "a", "Site"], { "space.project": dirtied({ name: "a", project: { name: "Site" } }) });
s("project refused", ["project", "a", "Site"], { "space.project": refuse });
const asked = (args) => ({ bot: { name: "Ada" }, space: { name: "Today" }, ...(args[1].panel && { panel: { title: args[1].panel } }), chatId: "c1", seen: args });
s("ask", ["ask", "Today", "--bot", "Ada", "what", "now"], { "space.ask": asked });
s("ask panel", ["ask", "Today", "--bot", "Ada", "--panel", "News", "--file", "m.txt"], { "space.ask": asked }, { files: { "m.txt": "line one\r\nline two\n\n" } });
s("ask stdin", ["ask", "Today", "--bot", "Ada", "--file", "-", "--json"], { "space.ask": asked }, { stdin: "from a pipe\n" });
s("ask both", ["ask", "Today", "--bot", "Ada", "x", "--file", "m.txt"], {}, { files: { "m.txt": "x" } });
s("ask nothing", ["ask", "Today", "--bot", "Ada"], {});
s("ask blank file", ["ask", "Today", "--bot", "Ada", "--file", "m.txt"], {}, { files: { "m.txt": " \n" } });
s("ask missing file", ["ask", "Today", "--bot", "Ada", "--file", "nope.txt"], {});
s("ask no bot", ["ask", "Today", "hi"], {});
s("ask usage", ["ask", "--bot", "Ada"], {});
s("ask dirty", ["ask", "Today", "--bot", "Ada", "x"], { "space.ask": dirtied({ bot: { name: "Ada" }, space: { name: "T" }, panel: { title: "P" }, chatId: "c" }) });
s("ask refused", ["ask", "Today", "--bot", "Ada", "x"], { "space.ask": refuse });

// Panels.
const p = (name, argv, replies, more) => add("panels " + name, ["panels", ...argv], replies, more);
const got = (value, extra = {}) => ({ "panel.get": value, ...extra });
p("list", ["list"], { "panel.list": [panel, plain, { ...plain, routine: { meaning: "m", enabled: false } }] });
p("list filtered", ["list", "--space", "Today", "--bot", "Ada"], { "panel.list": [] });
p("list json", ["list", "--json"], { "panel.list": [panel] });
p("list dirty", ["list"], { "panel.list": dirtied([panel]) });
p("list refused", ["list"], { "panel.list": refuse });
p("show", ["show", "News"], got(panel));
p("show space", ["show", "News", "--space", "Today"], got(plain));
p("show json", ["show", "News", "--json"], got(panel));
p("show paused", ["show", "News"], got({ ...panel, hidden: true, refreshing: false, project: null, createdBy: null, updatedAt: null, routine: { meaning: "m", enabled: false, timezone: "UTC", nextAt: soon, fastMinutes: 1 }, last: { by: "Ada", at: past }, state: null, blocks: [{ type: "metric", label: "a", value: "b" }] }));
p("show bad zone", ["show", "News"], got({ ...panel, routine: { ...routine, timezone: "Nope/Zone", prompt: "" } }));
p("show dirty", ["show", "News"], got(dirtied(panel)));
p("show refused", ["show", "News"], got(refuse));
p("show usage", ["show"], {});
for (const [word, extra] of [["hide", []], ["unhide", []]]) {
  p(word, [word, "News"], got(panel, { "panel.change": panel }));
  p(word + " odd", [word, "x", "--space", "S"], got(plain, { "panel.change": plain }));
  p(word + " dirty", [word, "x"], got(dirtied(panel), { "panel.change": dirtied(panel) }));
  p(word + " refused", [word, "x"], got(panel, { "panel.change": refuse }));
  p(word + " usage", [word], {});
}
p("size", ["size", "News", "tall"], got(panel, { "panel.change": (args) => ({ ...panel, size: args[1] }) }));
p("size usage", ["size", "News"], {});
p("size refused", ["size", "News", "huge"], got(panel, { "panel.change": refuse }));
p("order", ["order", "News", "earlier"], got(panel, { "panel.change": panel }));
p("order json", ["order", "News", "later", "--json"], got(plain, { "panel.change": plain }));
p("order usage", ["order", "News"], {});
p("order refused", ["order", "News", "up"], got(panel, { "panel.change": refuse }));
p("move", ["move", "News", "Other"], got(panel, { "panel.move": (args) => ({ ...panel, space: { name: JSON.stringify(args) } }) }));
p("move before", ["move", "News", "Other", "--before", "Old"], got(panel, { "panel.move": (args) => ({ ...panel, space: { name: JSON.stringify(args) } }) }));
p("move standalone", ["move", "News", "App", "--standalone"], got(panel, { "panel.move": (args) => ({ ...panel, space: { name: JSON.stringify(args) } }) }));
p("move both", ["move", "News", "App", "--standalone", "--before", "x"], got(panel));
p("move usage", ["move", "News"], {});
p("move refused", ["move", "News", "x"], got(panel, { "panel.move": refuse }));
p("project", ["project", "News", "Site"], got(panel, { "panel.project": panel }));
p("project none", ["project", "News", "--none"], got(panel, { "panel.project": plain }));
p("project neither", ["project", "News"], {});
p("project usage", ["project"], {});
p("project refused", ["project", "News", "x"], got(panel, { "panel.project": refuse }));
p("refresh", ["refresh", "News"], got(panel, { "panel.refresh": panel }));
p("refresh odd", ["refresh", "x"], got(plain, { "panel.refresh": plain }));
p("refresh dirty", ["refresh", "x"], got(dirtied(panel), { "panel.refresh": dirtied(panel) }));
p("refresh refused", ["refresh", "x"], got(panel, { "panel.refresh": refuse }));
p("refresh usage", ["refresh"], {});

const review = (extra = {}) => ({ bot: "Ada", meaning: "Every day at 09:00", timezone: "America/New_York", next: [soon, "2027-03-20T09:00:00Z"], prompt: "Say the news.\nBriefly.", ...extra });
const made = (args) => ({ chatId: "c3", bot: { name: "Ada" }, space: { name: "Today" }, ...(args[0].refresh && { routine: true }), seen: args });
const making = (extra = {}, r = review()) => ({ "panel.new": made, "panel.routine.review": r, ...extra });
const news = ["new", "--space", "Today", "--bot", "Ada"];
p("new", [...news, "A", "news", "panel"], making());
p("new json", [...news, "x", "--json", "--standalone", "--start", "table", "--project", "Site"], making());
p("new file", [...news, "--file", "-"], making(), { stdin: "from a pipe\n" });
p("new refresh cannot ask", [...news, "x", "--refresh", "daily", "--at", "09:00"], making());
p("new refresh yes", [...news, "x", "--refresh", "daily", "--at", "09:00", "--timezone", "UTC", "--yes"], making());
p("new refresh weekly", [...news, "x", "--refresh", " weekly ", "--at", "09:00", "--days", "mon, wed,,fri", "--yes", "--json"], making());
p("new refresh cron fast", [...news, "x", "--refresh", "*/5 * * * *", "--yes"], making({}, review({ fastMinutes: 5, replaces: { meaning: "Old", enabled: false } })));
p("new refresh cron with at", [...news, "x", "--refresh", "0 9 * * *", "--at", "09:00"], making());
p("new at without refresh", [...news, "x", "--at", "09:00"], making());
p("new no space", ["new", "--bot", "Ada", "x"], {});
p("new no sentence", news, making());
p("new dirty", [...news, "x", "--refresh", "daily", "--yes"], making({ "panel.new": dirtied({ chatId: "c", bot: { name: "A" }, space: { name: "S" } }) }, dirtied(review({ replaces: { meaning: "Old", enabled: true } }))));
p("new refused", [...news, "x"], making({ "panel.new": refuse }));
p("new review refused", [...news, "x", "--refresh", "daily", "--yes"], making({ "panel.routine.review": refuse }));
p("ask", ["ask", "News", "--bot", "Ada", "why"], got(panel, { "panel.ask": { bot: { name: "Ada" }, panel: { title: "News" }, chatId: "c2" } }));
p("ask json", ["ask", "News", "--bot", "Ada", "--file", "-", "--json"], got(panel, { "panel.ask": (args) => ({ seen: args }) }), { stdin: "q" });
p("ask no bot", ["ask", "News", "why"], {});
p("ask no message", ["ask", "News", "--bot", "Ada"], {});
p("ask usage", ["ask", "--bot", "Ada"], {});
p("ask dirty", ["ask", "News", "--bot", "Ada", "x"], got(panel, { "panel.ask": dirtied({ bot: { name: "A" }, panel: { title: "P" }, chatId: "c" }) }));
p("ask refused", ["ask", "News", "--bot", "Ada", "x"], got(panel, { "panel.ask": refuse }));
p("remove cannot ask", ["remove", "News"], got(panel, { "panel.remove": panel }));
p("remove yes", ["remove", "News", "--yes"], got(panel, { "panel.remove": panel }));
p("remove bare", ["remove", "x", "--yes", "--json"], got(plain, { "panel.remove": plain }));
p("remove dirty", ["remove", "News", "--yes"], got(dirtied(panel), { "panel.remove": dirtied(panel) }));
p("remove refused", ["remove", "News", "--yes"], got(panel, { "panel.remove": refuse }));
p("remove usage", ["remove"], {});

const saved = { ...panel, routine: { meaning: "Every day at 09:00", nextAt: soon, timezone: "UTC" } };
const setting = (extra = {}, r = review()) => got(panel, { "panel.routine.review": r, "panel.routine.set": saved, ...extra });
const set = ["routine", "set", "News"];
p("routine set cannot ask", [...set, "--cadence", "daily", "--at", "09:00", "--prompt", "Say it"], setting());
p("routine set yes", [...set, "--cadence", "weekly", "--at", "09:00", "--days", "mon fri", "--timezone", "UTC", "--prompt", "Say it", "--yes"], setting());
p("routine set cron", [...set, "--cron", "0 9 * * 1", "--file", "p.txt", "--yes", "--json"], setting({}, review({ fastMinutes: 1 })), { files: { "p.txt": "from a file\r\n\r\n" } });
p("routine set stdin", [...set, "--cadence", "daily", "--file", "-", "--yes"], setting(), { stdin: "from a pipe\n" });
p("routine set no schedule", [...set, "--prompt", "x"], setting());
p("routine set cron and at", [...set, "--cron", "x", "--at", "1", "--prompt", "x"], setting());
p("routine set no prompt", [...set, "--cadence", "daily"], {});
p("routine set blank prompt", [...set, "--cadence", "daily", "--prompt", "  "], {});
p("routine set both prompts", [...set, "--prompt", "x", "--file", "p.txt"], {});
p("routine set usage", ["routine", "set"], {});
p("routine set dirty", [...set, "--cadence", "daily", "--prompt", "x", "--yes"], setting({ "panel.get": dirtied(panel), "panel.routine.set": dirtied(saved) }, dirtied(review({ replaces: { meaning: "Old" } }))));
p("routine set refused", [...set, "--cadence", "daily", "--prompt", "x", "--yes"], setting({ "panel.routine.set": refuse }));
p("routine pause", ["routine", "pause", "News"], got(panel, { "panel.routine.pause": panel }));
p("routine pause odd", ["routine", "pause", "x"], got(plain, { "panel.routine.pause": plain }));
p("routine pause refused", ["routine", "pause", "x"], got(panel, { "panel.routine.pause": refuse }));
p("routine pause usage", ["routine", "pause"], {});
const slow = { ...panel, routine: { ...routine, fastMinutes: undefined } };
p("routine resume slow", ["routine", "resume", "News"], got(slow, { "panel.routine.resume": saved }));
p("routine resume fast cannot ask", ["routine", "resume", "News"], got(panel, { "panel.routine.resume": saved }));
p("routine resume fast yes", ["routine", "resume", "News", "--yes"], got(panel, { "panel.routine.resume": saved }));
p("routine resume no routine", ["routine", "resume", "x", "--json"], got(plain, { "panel.routine.resume": refuse }));
p("routine resume dirty", ["routine", "resume", "x", "--yes"], got(dirtied(panel), { "panel.routine.resume": dirtied(saved) }));
p("routine resume usage", ["routine", "resume"], {});
p("routine remove cannot ask", ["routine", "remove", "News"], got(panel, { "panel.routine.remove": panel }));
p("routine remove yes", ["routine", "remove", "News", "--yes"], got(panel, { "panel.routine.remove": panel }));
p("routine remove none", ["routine", "remove", "x", "--yes"], got(plain));
p("routine remove dirty", ["routine", "remove", "x", "--yes"], got(dirtied(panel), { "panel.routine.remove": dirtied(panel) }));
p("routine remove refused", ["routine", "remove", "x", "--yes"], got(panel, { "panel.routine.remove": refuse }));
p("routine remove usage", ["routine", "remove"], {});

const state = (extra = {}) => got(panel, { "panel.state": (args) => ({ panel: { title: "News" }, rev: 8, keys: Object.keys(args[1]), seen: args }), ...extra });
p("set-state json value", ["set-state", "News", "k", "{\"a\":[1,true]}"], state());
p("set-state number", ["set-state", "News", "k", "5", "--json"], state());
p("set-state big number", ["set-state", "News", "k", "1e21", "--json"], state());
p("set-state text", ["set-state", "News", "k", "hello there", "--label", "ticked"], state());
p("set-state null", ["set-state", "News", "k", "null", "--json"], state());
p("set-state remove", ["set-state", "News", "k", "--remove"], state());
p("set-state file", ["set-state", "News", "--file", "s.json"], state(), { files: { "s.json": "{\"a\":1,\"b\":null}" } });
p("set-state stdin", ["set-state", "News", "--file", "-", "--json"], state(), { stdin: "{\"z\":2,\"a\":1}" });
p("set-state empty file", ["set-state", "News", "--file", "s.json"], state(), { files: { "s.json": "{}" } });
p("set-state bad file", ["set-state", "News", "--file", "s.json"], state(), { files: { "s.json": "{" } });
p("set-state array file", ["set-state", "News", "--file", "s.json"], state(), { files: { "s.json": "[1]" } });
p("set-state missing file", ["set-state", "News", "--file", "nope.json"], state());
p("set-state file and key", ["set-state", "News", "k", "--file", "s.json"], state());
p("set-state file and remove", ["set-state", "News", "--remove", "--file", "s.json"], state());
p("set-state no key", ["set-state", "News"], state());
p("set-state no value", ["set-state", "News", "k"], state());
p("set-state no value dirty", ["set-state", "News", "k\u0007"], state());
p("set-state remove value", ["set-state", "News", "k", "v", "--remove"], state());
p("set-state usage", ["set-state"], {});
p("set-state too many", ["set-state", "a", "b", "c", "d"], {});
p("set-state dirty", ["set-state", "News", "k", "1"], state({ "panel.state": dirtied({ panel: { title: "P" }, rev: 1, keys: ["a", "b"] }) }));
p("set-state refused", ["set-state", "News", "k", "1"], state({ "panel.state": refuse }));
const noted = { panel: { title: "News" }, note: { id: "n-new" } };
p("note", ["note", "News", "a", "note"], got(panel, { "panel.note": noted }));
p("note file", ["note", "News", "--file", "-", "--json"], got(panel, { "panel.note": (args) => ({ seen: args }) }), { stdin: "x\r\ny\n" });
p("note nothing", ["note", "News"], got(panel));
p("note usage", ["note"], {});
p("note dirty", ["note", "News", "x"], got(panel, { "panel.note": dirtied(noted) }));
p("note refused", ["note", "News", "x"], got(panel, { "panel.note": refuse }));
const unnote = (value = panel, extra = {}) => got(value, { "panel.noteRemove": (args) => ({ removed: args[1], panel: { title: "News" } }), ...extra });
p("remove-note cannot ask", ["remove-note", "News", "2"], unnote());
p("remove-note number", ["remove-note", "News", "1", "--yes"], unnote());
p("remove-note id", ["remove-note", "News", "n-def", "--yes"], unnote());
p("remove-note prefix", ["remove-note", "News", "n-a", "--yes", "--json"], unnote());
p("remove-note unknown", ["remove-note", "News", "zzz", "--yes"], unnote());
p("remove-note zero", ["remove-note", "News", "0", "--yes"], unnote());
p("remove-note blank", ["remove-note", "News", " 2 ", "--yes"], unnote());
p("remove-note no author", ["remove-note", "News", "1", "--yes"], unnote({ ...panel, notes: [{ id: "n1" }] }));
p("remove-note dirty", ["remove-note", "News", "1", "--yes"], unnote(dirtied(panel)));
p("remove-note refused", ["remove-note", "News", "1", "--yes"], unnote(panel, { "panel.noteRemove": refuse }));
p("remove-note usage", ["remove-note", "News"], {});

const rows = { columns: ["a", "b"], rows: [{ a: 1, b: "x" }, { a: null }, { a: { n: 1 }, b: [1, 2] }, { a: 1.5e30, b: false }] };
p("db-query", ["db-query", "News", "select", "*", "from", "t"], got(panel, { "panel.dbQuery": rows }));
p("db-query params", ["db-query", "News", "select ?", "--params", "[1,\"a\"]"], got(panel, { "panel.dbQuery": (args) => ({ columns: ["args"], rows: [{ args: JSON.stringify(args) }] }) }));
p("db-query no rows", ["db-query", "News", "select 1", "--json"], got(panel, { "panel.dbQuery": { columns: [], rows: [] } }));
p("db-query empty", ["db-query", "News", "select 1"], got(panel, { "panel.dbQuery": { columns: ["a"], rows: [] } }));
p("db-query bad params", ["db-query", "News", "select 1", "--params", "{"], got(panel));
p("db-query dirty", ["db-query", "News", "select 1"], got(panel, { "panel.dbQuery": { columns: ["a" + D], rows: [{ ["a" + D]: "v" + D }] } }));
p("db-query refused", ["db-query", "News", "drop"], got(panel, { "panel.dbQuery": refuse }));
p("db-query usage", ["db-query", "News"], {});
p("db-exec", ["db-exec", "News", "insert", "into", "t"], got(panel, { "panel.dbExec": { changes: 1 } }));
p("db-exec many", ["db-exec", "News", "x", "--params", "{\"a\":1}", "--json"], got(panel, { "panel.dbExec": (args) => ({ changes: 2, seen: args }) }));
p("db-exec bad params", ["db-exec", "News", "x", "--params", "nope"], got(panel));
p("db-exec usage", ["db-exec"], {});
p("db-exec refused", ["db-exec", "News", "x"], got(panel, { "panel.dbExec": refuse }));
p("versions", ["versions", "News"], got(panel, { "panel.versions": { versions: [{ id: "v2", live: true, hasDbSnapshot: true, createdAt: past }, { id: "v1", createdAt: past }] } }));
p("versions none", ["versions", "News"], got(panel, { "panel.versions": {} }));
p("versions json", ["versions", "News", "--json"], got(panel, { "panel.versions": { versions: [] } }));
p("versions refused", ["versions", "News"], got(panel, { "panel.versions": refuse }));
p("versions usage", ["versions"], {});
const rolled = { panel: { title: "News" }, versionId: "v1", restoredDb: true };
p("rollback cannot ask", ["rollback", "News", "v1"], got(panel, { "panel.rollback": rolled }));
p("rollback yes", ["rollback", "News", "v1", "--yes"], got(panel, { "panel.rollback": rolled }));
p("rollback no db", ["rollback", "News", "v1", "--yes"], got(panel, { "panel.rollback": { ...rolled, restoredDb: false } }));
p("rollback dirty", ["rollback", "News", "v1\u0007", "--yes"], got(dirtied(panel), { "panel.rollback": dirtied(rolled) }));
p("rollback refused", ["rollback", "News", "v9", "--yes"], got(panel, { "panel.rollback": refuse }));
p("rollback usage", ["rollback", "News"], {});
p("snapshot", ["snapshot", "News"], got(panel, { "panel.snapshot": { html: "<!doctype html>\n<p>hi</p>\n" } }));
p("snapshot json", ["snapshot", "News", "--json"], got(panel, { "panel.snapshot": { html: "<p>\u001b</p>" } }));
p("snapshot control piped", ["snapshot", "News"], got(panel, { "panel.snapshot": { html: "<p>\u001b[2J</p>" } }));
p("snapshot refused", ["snapshot", "News"], got(panel, { "panel.snapshot": refuse }));
p("snapshot usage", ["snapshot"], {});

// Cards.
const c = (name, argv, replies, more) => add("cards " + name, ["cards", ...argv], replies, more);
c("list", ["list"], { "card.list": [card, bare] });
c("list filtered", ["list", "--space", "Feed", "--kind", "feed", "--status", "done", "--bot", "Ada"], { "card.list": [] });
c("list all", ["list", "--status", "all"], { "card.list": [] });
c("list none", ["list"], { "card.list": [] });
c("list json", ["list", "--json"], { "card.list": [bare] });
c("list dirty", ["list"], { "card.list": dirtied([card]) });
c("list refused", ["list"], { "card.list": refuse });
c("show", ["show", "Walk"], { "card.get": card });
c("show bare", ["show", "Note"], { "card.get": bare });
c("show json", ["show", "Note", "--json"], { "card.get": bare });
c("show dirty", ["show", "Walk"], { "card.get": dirtied(card) });
c("show refused", ["show", "Walk"], { "card.get": refuse });
c("show usage", ["show"], {});
const acted = (extra = {}) => ({ "card.get": card, "card.act": (args) => ({ card: { title: "Walk", status: "done", id: "k1" }, seen: args, ...extra }) });
c("act", ["act", "Walk", "done"], acted());
c("act value", ["act", "Walk", "goal", "health"], acted({ created: { id: "g1", title: "Walk more" } }));
c("act json", ["act", "Walk", "down", "Not relevant", "--json"], acted());
c("act delete cannot ask", ["act", "Walk", "delete"], acted());
c("act delete yes", ["act", "Walk", "delete", "--yes"], acted({ deleted: true }));
c("act dirty", ["act", "Walk", "delete", "--yes"], { "card.get": dirtied(card), "card.act": dirtied({ deleted: true, card: { title: "W" } }) });
c("act created dirty", ["act", "Walk", "goal"], { "card.act": dirtied({ card: { title: "W", status: "done" }, created: { id: "g", title: "G" } }) });
c("act usage", ["act", "Walk"], {});
c("act too many", ["act", "Walk", "goal", "x", "y"], {});
c("act refused", ["act", "Walk", "nope"], { "card.act": refuse });
c("brief", ["brief"], { "card.brief": { text: "Only news.\nShort." } });
c("brief none", ["brief"], { "card.brief": {} });
c("brief json", ["brief", "--json"], { "card.brief": { text: "" } });
c("brief dirty", ["brief"], { "card.brief": { text: "a\u001b[2J\nb" } });
c("brief refused", ["brief"], { "card.brief": refuse });
c("set-brief", ["set-brief", "Only", "news"], { "card.setBrief": (args) => ({ message: "Saved " + args[0] }) });
c("set-brief words", ["set-brief", "a", "b"], { "card.setBrief": (args) => ({ message: "Saved " + args[0] }) });
c("set-brief clear", ["set-brief", "--clear", "ignored"], { "card.setBrief": (args) => ({ message: "Cleared " + JSON.stringify(args) }) });
c("set-brief json", ["set-brief", "x", "--json"], { "card.setBrief": { message: "ok" } });
c("set-brief usage", ["set-brief"], {});
c("set-brief refused", ["set-brief", "x"], { "card.setBrief": refuse });

// Goals.
const g = (name, argv, replies, more) => add("goals " + name, ["goals", ...argv], replies, more);
g("add", ["add", "Run", "a", "marathon"], { "goal.create": (args) => ({ id: "g1", title: args[0].title }) });
g("add all", ["add", "Sub", "--body", "b", "--category", "health", "--parent", "g1", "--bot", "Ada", "--json"], { "goal.create": (args) => ({ id: "g2", seen: args }) });
g("add under", ["add", "Sub", "--parent", "g1"], { "goal.create": { id: "g2", title: "Sub", parentGoalId: "g1" } });
g("add usage", ["add"], {});
g("add blank", ["add", " "], {});
g("add dirty", ["add", "x"], { "goal.create": dirtied({ id: "g", title: "T" }) });
g("add refused", ["add", "x"], { "goal.create": refuse });
const workspace = { goal: card, subgoals: [{ id: "g3", status: "open", title: "Stretch" }], study: { standing: "ok", nextStep: "" }, progress: { total: 9, entries: [{ at: "2026-11-02T10:00:00Z", text: "ran 5k" }, { text: "rested" }] }, briefs: [{ date: "2026-11-01", read: true }, { date: "2026-11-08" }] };
g("show", ["show", "Walk"], { "goal.read": workspace });
g("show bare", ["show", "Walk", "--limit", "5"], { "goal.read": (args) => ({ goal: { ...bare, title: JSON.stringify(args) }, subgoals: [], progress: { entries: [] }, briefs: [] }) });
g("show bad limit", ["show", "Walk", "--limit", "0"], { "goal.read": (args) => ({ goal: { ...bare, title: JSON.stringify(args) } }) });
g("show odd limit", ["show", "Walk", "--limit", "x"], { "goal.read": (args) => ({ goal: { ...bare, title: JSON.stringify(args) } }) });
g("show json", ["show", "Walk", "--json"], { "goal.read": workspace });
g("show dirty", ["show", "Walk"], { "goal.read": dirtied(workspace) });
g("show refused", ["show", "Walk"], { "goal.read": refuse });
g("show usage", ["show"], {});
const logged = (args) => ({ progressCount: 3, entry: { text: args[1].text + " " + (args[1].tags ?? []).join("|") } });
g("progress", ["progress", "Walk", "ran", "far"], { "goal.progress": logged });
g("progress tags", ["progress", "Walk", "x", "--tags", " a, b ,,"], { "goal.progress": logged });
g("progress no tags", ["progress", "Walk", "x", "--tags", " , ", "--json"], { "goal.progress": (args) => ({ seen: args }) });
g("progress usage", ["progress", "Walk"], {});
g("progress dirty", ["progress", "Walk", "x"], { "goal.progress": dirtied({ progressCount: 1, entry: { text: "t" } }) });
g("progress refused", ["progress", "Walk", "x"], { "goal.progress": refuse });
g("doc", ["doc", "Walk", "the", "plan"], { "goal.doc": {} });
g("doc file", ["doc", "Walk", "--file", "-", "--json"], { "goal.doc": (args) => ({ seen: args }) }, { stdin: "# Goal\r\nx\n" });
g("doc nothing", ["doc", "Walk"], {});
g("doc usage", ["doc"], {});
g("doc refused", ["doc", "Walk", "x"], { "goal.doc": refuse });
g("note", ["note", "Walk", "a.md", "text"], { "goal.note": { path: "notes/a.md" } });
g("note file", ["note", "Walk", "a.md", "--file", "n.txt", "--json"], { "goal.note": (args) => ({ seen: args }) }, { files: { "n.txt": "body\n" } });
g("note nothing", ["note", "Walk", "a.md"], {});
g("note usage", ["note", "Walk"], {});
g("note dirty", ["note", "Walk", "a.md", "x"], { "goal.note": dirtied({ path: "p" }) });
g("note refused", ["note", "Walk", "a.md", "x"], { "goal.note": refuse });
g("letter-read", ["letter-read", "Walk", "2026-11-01"], { "goal.letterRead": (args) => ({ date: args[1], read: args[2] }) });
g("letter-unread", ["letter-read", "Walk", "2026-11-01", "--unread", "--json"], { "goal.letterRead": (args) => ({ date: args[1], read: args[2] }) });
g("letter-read usage", ["letter-read", "Walk"], {});
g("letter-read refused", ["letter-read", "Walk", "x"], { "goal.letterRead": refuse });
g("leads", ["leads", "Ada"], { "goal.leads": { bot: { name: "Ada" }, leads: [{ id: "l1", state: "open", confidence: 0.75, candidate: "Sleep more" }, { id: "l2", state: "done" }] } });
g("leads all", ["leads", "Ada", "--all"], { "goal.leads": (args) => ({ bot: { name: JSON.stringify(args) }, leads: [] }) });
g("leads json", ["leads", "Ada", "--json"], { "goal.leads": { bot: { name: "Ada" }, leads: [] } });
g("leads dirty", ["leads", "Ada"], { "goal.leads": dirtied({ bot: { name: "A" }, leads: [{ id: "l", state: "open", confidence: 1, candidate: "c" }] }) });
g("leads usage", ["leads"], {});
g("leads refused", ["leads", "Ada"], { "goal.leads": refuse });
g("lead-respond convert", ["lead-respond", "Ada", "l1", "convert", "--category", "health"], { "goal.leadRespond": (args) => ({ goal: { id: "g9", title: JSON.stringify(args) } }) });
g("lead-respond dismiss", ["lead-respond", "Ada", "l1", "dismiss"], { "goal.leadRespond": {} });
g("lead-respond dirty", ["lead-respond", "Ada", "l\u0007", "dismiss"], { "goal.leadRespond": {} });
g("lead-respond usage", ["lead-respond", "Ada", "l1"], {});
g("lead-respond refused", ["lead-respond", "Ada", "l1", "x"], { "goal.leadRespond": refuse });

export default cases;
