// Writes the golden vectors the Rust tests replay: node tests/generate.mjs
// Every answer comes from the JavaScript modules in desktop/desktop, run as they are.
// pure.json: the pure functions. goals.json: scripts on a goal folder. scenarios.json: whole workspaces (tests/scenario-js.mjs).
import { mkdirSync, writeFileSync, mkdtempSync, rmSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const host = resolve(here, "../../../../desktop/desktop");
// The home is `USERPROFILE` on Windows.
process.env.HOME = process.env.USERPROFILE = mkdtempSync(join(tmpdir(), "botkins-spaces-home-"));
const load = (file) => import(pathToFileURL(join(host, file)).href);
await load("workspace.mjs"); // the entry the host loads first: some modules import each other in a ring
const snapshot = await load("panel-snapshot.mjs");
const events = await load("headless/space-events.mjs");
const modelJson = await load("model-json.mjs");
const goals = await load("goal-workspaces.mjs");
const study = await load("goal-study.mjs");
const board = await load("board.mjs");
const spaces = await load("spaces.mjs");

const out = join(here, "golden");
mkdirSync(out, { recursive: true });
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

// ── pure.json ────────────────────────────────────────────────────────────────────────────────

const cases = [];
const record = (fn, call, ...args) => {
  const copy = clone(args);
  let result;
  try {
    const value = call(...clone(args));
    result = value === undefined ? {} : { ok: clone(value) };
  } catch (error) {
    result = { error: String(error.message) };
  }
  cases.push({ fn, args: copy, ...result });
};
const each = (fn, call, lists) => lists.forEach((args) => record(fn, call, ...args));

// Inert html.
const pages = [
  "", "<p>Hello</p>", "<script>alert(1)</script><p>after</p>", "<p onclick=\"x()\">Click</p>", "<a href=\"javascript:alert(1)\">go</a>", "<a href=\"https://example.com/a?b=1&c=2\">link</a>",
  "<img src=\"https://example.com/x.png\" alt=\"x\">", "<img src=data:image/png;base64,AAAA>", "<iframe src=\"https://example.com\"></iframe><p>y</p>", "<style>body{background:url(https://x/y)}</style><p>z</p>",
  "<form action=\"/post\"><input name=a><button>Go</button></form>", "<!-- a comment --><p>c</p>", "<svg><script>1</script><circle r=1 /></svg>", "<object data=x></object><embed src=y>", "<meta http-equiv=\"refresh\" content=\"0;url=x\">",
  "<link rel=\"stylesheet\" href=\"https://x/y.css\"><p>l</p>", "<base href=\"https://evil/\"><p>b</p>", "<p style=\"background:url(javascript:1)\">s</p>", "<table><tr><td>1</td><td>2</td></tr></table>",
  "<div><div><p>deep &amp; <b>bold</b> &lt;tag&gt;</p></div></div>", "<p>caf\u00e9 \ud83d\ude00</p>", "<SCRIPT>bad()</SCRIPT><P ONCLICK=x>Upper</P>", "<p title='single' data-x=1>attrs</p>", "<button type=submit onclick=go()>B</button>",
  "<a href=\"//example.com/x\">proto</a>", "<a href=\" JaVaScRiPt:alert(1)\">sp</a>", "<video src=x controls></video><audio src=y></audio>", "<noscript><p>n</p></noscript>", "<template><p>t</p></template>", "<p>unclosed <b>bold",
  "<h1>Title</h1><ul><li>a</li><li>b</li></ul>", "text only", "<![CDATA[x]]><p>q</p>", "<p>a</p><script src=x></script>",
];
each("sanitizeInertHtml", snapshot.sanitizeInertHtml, pages.map((page) => [page]));

// Static snapshots: frames come as a table of `{ html, data, sqlite, tables }`.
const framesOf = (table) => ({
  html: (id) => {
    if (!table[id] || table[id].gone) throw new Error("This view no longer exists.");
    return table[id].html;
  },
  data: (id) => table[id]?.data,
  hasSqlite: (id) => Boolean(table[id]?.sqlite),
  sqlite: { readStaticTables: (id) => table[id].tables },
});
const snapshotCase = (panel, table, capturedAt, includeSqliteTables = true) => {
  const copy = clone([panel, table, capturedAt, includeSqliteTables]);
  let result;
  try {
    result = { ok: clone(snapshot.buildStaticPanelSnapshot({ panel: clone(panel), frames: framesOf(clone(table)), capturedAt, includeSqliteTables })) };
  } catch (error) {
    result = { error: String(error.message) };
  }
  cases.push({ fn: "buildStaticPanelSnapshot", args: copy, ...result });
};
const at = Date.UTC(2026, 10, 20, 15, 30, 45);
snapshotCase({ title: "Launch plan", blocks: [{ type: "text", text: "Hello **world**" }] }, {}, at);
snapshotCase({ title: "Chart", blocks: [{ type: "chart", kind: "bar", data: [{ label: "a", value: 3 }, { label: "b", value: 5 }] }] }, {}, at);
snapshotCase({ title: "Checklist", blocks: [{ type: "checklist", items: [{ text: "One", done: true }, { text: "Two", done: false }] }] }, {}, at);
snapshotCase({ title: "Table", blocks: [{ type: "table", columns: ["A", "B"], rows: [["1", "2"], ["3", "4"]] }] }, {}, at);
snapshotCase({ title: "Progress", blocks: [{ type: "progress", label: "Done", value: 7, max: 10 }, { type: "badges", items: ["x", "y"] }] }, {}, at);
snapshotCase({ title: "App", blocks: [{ type: "html", frame: "f1", height: 300 }], state: { count: 3 } }, { f1: { html: "<h1>App</h1><script>run()</script><p onclick=x()>p</p>", data: { rows: [1, 2] } } }, at);
snapshotCase({ title: "Db app", blocks: [{ type: "html", frame: "f2" }] }, { f2: { html: "<p>Db</p>", data: null, sqlite: true, tables: { todos: { columns: ["id", "title"], rows: [[1, "a"], [2, "b"]], truncated: false }, big: { columns: ["x"], rows: [[1]], truncated: true } } } }, at);
snapshotCase({ title: "Db app", blocks: [{ type: "html", frame: "f2" }] }, { f2: { html: "<p>Db</p>", sqlite: true, tables: { todos: { columns: ["id"], rows: [[1]], truncated: false } } } }, at, false);
snapshotCase({ title: "Gone", blocks: [{ type: "html", frame: "f3" }] }, { f3: { gone: true } }, at);
snapshotCase({ blocks: [] }, {}, at);
snapshotCase({ title: "Fancy \u00e9 title! / with *marks*", blocks: [{ type: "text", text: "x" }] }, {}, at);
snapshotCase({ title: "A".repeat(200), blocks: [] }, {}, at);
snapshotCase({ title: "Many", blocks: [{ type: "text", text: "a" }, { type: "html", frame: "f1" }, { type: "badges", items: [] }, { type: "kv", rows: [["k", "v"]] }] }, { f1: { html: "<p>x</p>" } }, at);
snapshotCase({ title: "Unknown block", blocks: [{ type: "mystery", x: 1 }, { type: "text", text: "<b>raw</b> & more" }] }, {}, at);
for (const panel of [{ title: "X", blocks: [{ type: "html", frame: "f2" }] }, { title: "X", blocks: [{ type: "text" }] }, { title: "X" }, { title: "X", blocks: [{ type: "html" }] }]) {
  each("panelHasSqliteFrames", (p, table, withFrames) => snapshot.panelHasSqliteFrames(p, withFrames ? framesOf(table) : undefined), [[panel, { f2: { sqlite: true } }, true], [panel, { f2: { sqlite: false } }, true], [panel, {}, false]]);
}

// Space events.
const handing = (list, throws) => {
  const seen = [];
  const bad = new Set(throws);
  events.handSpaceEvents(clone(list), (event) => {
    seen.push(event);
    if (bad.has(seen.length - 1)) throw new Error("listener");
  });
  return seen;
};
const plain = (n) => Array.from({ length: n }, (_, i) => ({ spaceId: "s", n: i }));
each("handSpaceEvents", handing, [[plain(3), []], [plain(25), []], [[1, "x", null, [], { a: 1 }, plain(1)[0]], []], [plain(5), [1, 3]], [[], []]]);
each("handSpaceEventsNotList", (value) => {
  const seen = [];
  events.handSpaceEvents(value, (event) => seen.push(event));
  return seen;
}, [[null], [{ a: 1 }], ["text"], [7]]);
const queueRun = (limit, steps) => {
  const queue = events.spaceEventQueue(limit);
  const taken = [];
  for (const step of steps) {
    if (step[0] === "add") queue.add(step[1]);
    else taken.push(queue.take(step[1] === null ? undefined : step[1]));
  }
  return taken;
};
each("spaceEventQueue", queueRun, [
  [3, [["add", 1], ["add", 2], ["take", null]]],
  [3, [["add", 1], ["add", 2], ["add", 3], ["add", 4], ["take", 2], ["take", 5]]],
  [50, [...Array.from({ length: 60 }, (_, i) => ["add", i]), ["take", 20], ["take", null]]],
  [2, [["take", 0], ["add", "a"], ["take", 0], ["take", 1], ["take", 1]]],
]);

// Model JSON.
const models = [
  '{"a":1}', ' {"a":1} ', '```json\n{"a":1}\n```', "```\n{\"a\":[1,2]}\n```", 'Here you go: {"a":1} thanks', "not json", "", '{"a":', '{"a":1', "[1,2,3]", '"text"', "null", '{"a":"b\\"c"}',
  'prefix {"a":{"b":[1,{"c":2}]}} suffix {"d":1}', '{"a":1}{"b":2}', "```json\n{\"a\":1}", "{'a':1}", '{"a":1,}', "\ufeff{\"a\":1}", '{"text":"caf\u00e9 \ud83d\ude00"}', "Result:\n\n```json\n{\"goals\":[{\"id\":\"g1\"}]}\n```\nDone",
];
for (const reason of [undefined, "end_turn", "max_tokens", "length", "refusal"]) each("parseModelJson", modelJson.parseModelJson, models.map((text) => [text, reason]));
each("safeStopReason", modelJson.safeStopReason, [[undefined], [null], ["stop"], ["end_turn"], ["max_tokens"], ["MAX_TOKENS"], ["length"], ["weird"], [""], [5], ["stop_sequence"], ["tool_use"]]);

// Goal workspaces: rules that need no folder.
each("assertSafeGoalId", goals.assertSafeGoalId, ["gol_abc", "a", "a.b", "..", ".", "a..b", "", "a/b", "a b", "x".repeat(120), "x".repeat(121), "\u00e9", ".hidden", "-x", "a\n"].map((id) => [id]));
each("assertSafeBotId", goals.assertSafeBotId, ["pip", "bot-1", "../x", "", "a/b", "A_b.c", "x".repeat(200)].map((id) => [id]));
each("assertSafeNoteRelPath", goals.assertSafeNoteRelPath, [
  ["a.md"], ["dir/a.md"], ["a/b/c.txt"], ["../x"], ["/abs"], ["a/../b"], [""], [" "], ["a\\b"], ["a\u0000b"], ["notes/.hidden"], ["a//b"], ["./a"], ["a/"], ["x".repeat(300) + ".md"], ["a.exe"], ["a"], ["dir/sub/\u00e9.md"],
]);
each("parseBriefMetadata", goals.parseBriefMetadata, [
  ["# Title\n\nBody text here.\n\nNext step: do it\n", "2026-01-02"], ["", "2026-01-02"], ["No heading just text", "2026-01-03"], ["# \n\n", "2026-01-04"], ["# Hello\n**Next step:** call mom\nMore", "2026-01-05"],
  ["# " + "T".repeat(300) + "\n" + "b".repeat(500), "2026-01-06"], ["## Sub\ntext\n- Next step - go", "2026-01-07"], ["# A\n\n\n\nB\n", "2026-01-08"],
]);
each("normalizeStudyState", goals.normalizeStudyState, [
  [{}, 1000], [null, 1000], [{ lastRunAt: 5, runs: 2 }, 1000], [{ lastRunAt: "x", notes: "n".repeat(5000) }, 1000], [{ lastRunAt: 12345, lastDate: "2026-01-01", leads: ["a"] }, 2000], [[], 1], ["text", 1],
]);
const lead = (over = {}) => ({ text: "Wants to learn piano", title: "Piano", rationale: "Mentioned twice", category: "interests", confidence: 0.7, signals: ["piano", "lessons"], sourceChatId: "c1", ...over });
each("buildGoalLeadEntry", (bot, raw, now, by, secrets) => goals.buildGoalLeadEntry(bot, raw, { now, by: by ?? undefined, secrets }), [
  ["pip", lead(), 1000, undefined, []], ["pip", lead({ text: "" }), 1000, undefined, []], ["pip", lead({ text: "My key is sk-abcdefghijklmnopqrstuvwx" }), 1000, undefined, []], ["pip", lead({ confidence: 5 }), 1000, "upkeep:x", []],
  ["pip", lead({ category: "nope" }), 1000, undefined, []], ["pip", lead({ signals: Array.from({ length: 20 }, (_, i) => "s" + i) }), 1000, undefined, []], ["pip", lead({ text: "secret-thing here" }), 1000, undefined, ["secret-thing"]],
  ["../x", lead(), 1000, undefined, []], ["pip", "text", 1000, undefined, []], ["pip", lead({ text: "I live at 12 Main Street" }), 1000, undefined, []], ["pip", lead({ title: undefined }), 1000, undefined, []],
]);
const leadEntry = (over) => ({ id: "gol_x", botId: "pip", text: "Wants to learn piano", title: "Piano", signals: ["piano", "lessons"], leadState: "pending", confidence: 0.7, ...over });
each("doesContextConfirmLead", goals.doesContextConfirmLead, [
  [leadEntry(), "I started piano lessons today"], [leadEntry(), "Nothing related"], [leadEntry(), ""], [leadEntry({ signals: [] }), "piano"], [leadEntry({ signals: ["Piano"] }), "PIANO time"],
  [leadEntry({ signals: ["a"] }), "a"], [leadEntry(), "lessons only"], [leadEntry({ signals: ["learn piano"] }), "I want to learn   piano"], [leadEntry({ text: "Learn the cello", signals: [] }), "learn the cello soon"],
]);
each("formatGoalLeadsPromptSection", goals.formatGoalLeadsPromptSection, [[[]], [[leadEntry()]], [[leadEntry(), leadEntry({ id: "gol_y", title: "Run", text: "Run a 5k", leadState: "offered" })]], [[leadEntry({ title: undefined })]]]);
const goal = { id: "g1", title: "Run a 5k", body: "Train", category: "health", status: "open" };
const brief = { date: "2026-01-02", title: "Good week", nextStep: "Run 3km", preview: "You ran twice.", content: "# Good week\n\nYou ran twice.\n\nNext step: Run 3km\n", read: false, bytes: 80 };
each("buildGoalLetterA2UIMessages", (g, b, bot, read) => goals.buildGoalLetterA2UIMessages({ goal: g, brief: b, bot, read }), [
  [goal, brief, { id: "pip", name: "Pip" }, false], [goal, { ...brief, read: true }, { id: "pip", name: "Pip" }, true], [goal, { ...brief, title: "", nextStep: "" }, { id: "pip" }, false], [{ ...goal, title: "T".repeat(300) }, brief, { id: "pip", name: "Pip" }, false],
  [goal, { ...brief, content: "x".repeat(3000) }, { id: "pip", name: "Pip" }, false],
]);
each("buildGoalLetterReadUpdateMessages", (id, date, read) => goals.buildGoalLetterReadUpdateMessages({ goalId: id, date, read }), [["g1", "2026-01-02", true], ["g1", "2026-01-02", false], ["g\"2", "2026-01-03", true]]);
each("formatGoalBriefingLetter", (a) => study.formatGoalBriefingLetter(a), [
  [{ goalTitle: "Run", date: "2026-01-02", headline: "Good week", body: "You ran twice.\nKeep going.", nextStep: "Run 3km" }], [{ goalTitle: "Run", date: "2026-01-02", headline: "", body: "Body", nextStep: "Next" }],
  [{ goalTitle: "Run", date: "2026-01-02", body: "", nextStep: "Next" }], [{ goalTitle: "Run", date: "2026-01-02", body: "Body", nextStep: "" }], [{ goalTitle: "Run", date: "2026-01-02", headline: "H".repeat(400), body: "B", nextStep: "N".repeat(900) }],
  [{ goalTitle: "Run", date: "2026-01-02", headline: "Has secret-x", body: "Body secret-x", nextStep: "Next secret-x", secrets: ["secret-x"] }],
]);

// Board helpers and rules of spaces that are plain functions.
each("isShowing", board.isShowing, [[{ status: "open" }, 10], [{ status: "open", snoozedUntil: 20 }, 10], [{ status: "open", snoozedUntil: 5 }, 10], [{ status: "done" }, 10], [{ status: "open", snoozedUntil: 10 }, 10]]);
each("checkedState", spaces.checkedState, [[{}], [{ a: 1 }], [[]], [null], ["x"], [Object.fromEntries(Array.from({ length: 201 }, (_, i) => ["k" + i, i]))], [{ nested: { a: [1, 2, { b: null }] } }]]);
each("cleanAsks", spaces.cleanAsks, [[["a", "b"]], [["  a\n b  ", "", "x".repeat(80), "c", "d"]], ["x"], [[1]], [[]], [["a\u202eb", "c\u0007d"]]]);

writeFileSync(join(out, "pure.json"), JSON.stringify(cases));

// ── goals.json: scripts on a goal folder ─────────────────────────────────────────────────────

const tree = (root) => {
  const found = {};
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const path = rel ? rel + "/" + name : name;
      if (statSync(full).isDirectory()) walk(full, path);
      else found[path] = readFileSync(full, "utf8");
    }
  };
  walk(root, "");
  return found;
};
const normalizeTimes = (value) => {
  if (Array.isArray(value)) return value.map(normalizeTimes);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === "updatedAt" && typeof item === "number" ? "T" : normalizeTimes(item)]));
  return value;
};

const scripts = [];
{
  const T0 = Date.UTC(2026, 0, 5, 12, 0, 0);
  const day = 24 * 60 * 60 * 1000;
  const toolSource = (at) => ({ type: "tool", runId: "r9", tool: "goal_study", evidenceId: "lead", at });
  const script = {
    name: "a goal folder",
    steps: [
      { fn: "readGoalWorkspace", args: ["g1", {}] },
      { fn: "writeGoalMd", args: ["g1", "# Run a 5k\n\nTrain three times a week.\n"] },
      { fn: "writeGoalMd", args: ["g1", "Has a secret-key here and 51.5074, -0.1278 coordinates"], secrets: ["secret-key"] },
      { fn: "readGoalMd", args: ["g1"] },
      { fn: "appendGoalProgress", args: ["g1", { text: "Ran 3km", botId: "pip", now: T0, confidence: 0.8, tags: ["run"], source: { type: "tool", runId: "r1", tool: "goal_progress_add", evidenceId: "progress", at: T0 } }], ground: false },
      { fn: "appendGoalProgress", args: ["g1", { text: "", botId: "pip", now: T0 }], ground: false },
      { fn: "appendGoalProgress", args: ["g1", { text: "Ran 5km\nwith a friend", botId: "pip", now: T0 + 1000, source: { type: "tool", runId: "r2", tool: "goal_progress_add", evidenceId: "progress", at: T0 + 1000 } }], ground: false },
      { fn: "readGoalProgress", args: ["g1", {}] },
      { fn: "readGoalProgress", args: ["g1", { limit: 1 }] },
      { fn: "readGoalProgress", args: ["g1", { since: T0 + 500 }] },
      { fn: "writeGoalBrief", args: ["g1", { date: "2026-01-04", content: "# First\n\nBody one.\n\nNext step: stretch\n" }, T0] },
      { fn: "writeGoalBrief", args: ["g1", { date: "2026-01-05", content: "# Second\n\nBody two.\n\nNext step: run\n", bypassWeeklyCap: true }, T0] },
      { fn: "writeGoalBrief", args: ["g1", { date: "bad", content: "x" }, T0] },
      { fn: "canWriteWeeklyBrief", args: ["g1", T0 + day] },
      { fn: "canWriteWeeklyBrief", args: ["g1", T0 + 9 * day] },
      { fn: "listGoalBriefs", args: ["g1", {}] },
      { fn: "listGoalBriefs", args: ["g1", { includeContent: true, limit: 1 }] },
      { fn: "readGoalBrief", args: ["g1", "2026-01-05"] },
      { fn: "readGoalBrief", args: ["g1", "2026-02-01"] },
      { fn: "markGoalLetterRead", args: ["g1", "2026-01-05", true, T0] },
      { fn: "isGoalLetterRead", args: ["g1", "2026-01-05"] },
      { fn: "getGoalLetterSummary", args: ["g1"] },
      { fn: "listGoalBriefs", args: ["g1", {}] },
      { fn: "markGoalLetterRead", args: ["g1", "2026-01-05", false, T0] },
      { fn: "writeGoalNote", args: ["g1", "plan/week1.md", "Monday run\nWednesday run"] },
      { fn: "writeGoalNote", args: ["g1", "../escape.md", "x"] },
      { fn: "writeGoalNote", args: ["g1", "top.md", "Top note secret-key"], secrets: ["secret-key"] },
      { fn: "listGoalNotes", args: ["g1", {}] },
      { fn: "listGoalNotes", args: ["g1", { includeContent: true, limit: 1 }] },
      { fn: "listGoalFiles", args: ["g1", {}] },
      { fn: "writeGoalStudy", args: ["g1", { lastRunAt: T0, runs: 2 }, T0] },
      { fn: "readGoalStudy", args: ["g1"] },
      { fn: "readGoalWorkspace", args: ["g1", {}] },
      { fn: "readGoalWorkspace", args: ["g1", { includeBriefContent: false, progressLimit: 1, notesLimit: 1 }] },
      { fn: "goalFolderExists", args: ["g1"] },
      { fn: "goalFolderExists", args: ["g2"] },
      { fn: "upsertGoalLead", args: ["pip", { text: "Wants to learn piano", title: "Piano", signals: ["piano", "lessons"], confidence: 0.7, category: "interests", source: toolSource(T0) }, T0] },
      { fn: "upsertGoalLead", args: ["pip", { text: "Wants to learn piano", title: "Piano", signals: ["piano", "lessons"], confidence: 0.9, category: "interests", source: toolSource(T0 + 1000) }, T0 + 1000] },
      { fn: "upsertGoalLead", args: ["pip", { text: "Wants to run a marathon", signals: ["marathon"], confidence: 0.5, source: toolSource(T0 + 2000) }, T0 + 2000] },
      { fn: "readGoalLeads", args: ["pip", { now: T0 + 3000 }] },
      { fn: "findMatchingGoalLeads", args: ["pip", "I am playing the piano and taking lessons", { now: T0 + 3000, max: 2, markOffered: true }] },
      { fn: "readGoalLeads", args: ["pip", { now: T0 + 4000 }] },
      { fn: "resolveGoalLead", args: ["pip", "{lead0}", "converted", { goalId: "g1", now: T0 + 5000 }] },
      { fn: "readGoalLeads", args: ["pip", { includeResolved: true, now: T0 + 6000 }] },
      { fn: "pruneGoalLeads", args: ["pip", T0 + 100 * day] },
      { fn: "readGoalLeads", args: ["pip", { includeResolved: true, now: T0 + 100 * day }] },
      { fn: "tree", args: [] },
      { fn: "deleteGoalLetterReadState", args: ["g1"] },
      { fn: "deleteGoalWorkspace", args: ["g1"] },
      { fn: "readGoalWorkspace", args: ["g1", {}] },
      { fn: "deleteGoalWorkspace", args: ["g1"] },
    ],
  };
  scripts.push(script);
}

/** The next note is a newer one on every system: notes are listed by their files' times, and Linux keeps those in ticks. */
const later = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
const runGoalScript = (script) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-goals-"));
  const steps = [];
  let leadId = null;
  const sub = (value) => JSON.parse(JSON.stringify(value).replace(/\{lead0\}/g, leadId ?? "none"));
  for (const step of script.steps) {
    const args = sub(step.args);
    let result;
    try {
      const secrets = step.secrets ?? [];
      let value;
      switch (step.fn) {
        case "writeGoalMd": value = goals.writeGoalMd(dir, args[0], args[1], { secrets }); break;
        case "writeGoalNote": value = goals.writeGoalNote(dir, args[0], args[1], args[2], { secrets }); later(); break;
        case "appendGoalProgress": value = goals.appendGoalProgress(dir, args[0], { ...args[1], secrets }); break;
        case "writeGoalBrief": value = goals.writeGoalBrief(dir, args[0], { ...args[1], secrets }, args[2]); break;
        case "upsertGoalLead": value = goals.upsertGoalLead(dir, args[0], args[1], { now: args[2] }); leadId ??= value?.id ?? null; break;
        case "resolveGoalLead": value = goals.resolveGoalLead(dir, args[0], args[1], args[2], args[3]); break;
        case "findMatchingGoalLeads": value = goals.findMatchingGoalLeads(dir, args[0], args[1], args[2]); break;
        case "markGoalLetterRead": value = goals.markGoalLetterRead(dir, args[0], args[1], args[2], args[3]); break;
        case "writeGoalStudy": value = goals.writeGoalStudy(dir, args[0], args[1], args[2]); break;
        case "getGoalLetterSummary": value = goals.getGoalLetterSummary(dir, args[0]); break;
        case "canWriteWeeklyBrief": value = goals.canWriteWeeklyBrief(dir, args[0], args[1]); break;
        case "listGoalFiles": value = goals.listGoalFiles(dir, args[0], args[1]); break;
        case "pruneGoalLeads": value = goals.pruneGoalLeads(dir, args[0], args[1]); break;
        case "readGoalLeads": value = goals.readGoalLeads(dir, args[0], args[1]); break;
        case "tree": value = tree(dir); break;
        default: value = goals[step.fn](dir, ...args);
      }
      result = value === undefined ? {} : { ok: clone(value) };
    } catch (error) {
      result = { error: String(error.message).split(dir).join("<data>") };
    }
    steps.push({ fn: step.fn, args: step.args, secrets: step.secrets ?? [], ...clone(result) });
  }
  rmSync(dir, { recursive: true, force: true });
  return { name: script.name, steps };
};
writeFileSync(join(out, "goals.json"), JSON.stringify(scripts.map(runGoalScript).map((run) => normalizeTimes(run))));
console.log("pure cases", cases.length);

// A panel's database as the JavaScript leaves it (database.json: the file, and what its store answers to some queries), which the Rust
// side opens in its place and asks the same.
{
  const { PanelSqliteStore } = await load("panel-sqlite.mjs");
  const dir = mkdtempSync(join(tmpdir(), "botkins-db-"));
  const id = "11111111-1111-4111-8111-111111111111";
  const store = new PanelSqliteStore(dir);
  store.ensure(id);
  const writes = [
    ["CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL, score REAL, body TEXT, done INTEGER DEFAULT 0)", []],
    ["CREATE INDEX notes_title ON notes (title)", []],
    ["INSERT INTO notes (title, score, body) VALUES (?, ?, ?)", ["alpha", 1.5, "first"]],
    ["INSERT INTO notes (title, score, body) VALUES (?, ?, ?)", ["caf\u00e9 \ud83d\ude00", 2, null]],
    ["INSERT INTO notes (title, score, body, done) VALUES (?, ?, ?, ?)", ["gamma", -0.25, "x".repeat(300), 1]],
    ["CREATE TABLE tags (note INTEGER REFERENCES notes(id), tag TEXT)", []],
    ["INSERT INTO tags VALUES (1, 'a'), (1, 'b'), (3, 'c')", []],
  ];
  for (const [sql, params] of writes) store.exec(id, sql, params);
  store.closeAll();
  const file = readFileSync(join(dir, id + ".db"));
  const reader = new PanelSqliteStore(dir);
  const queries = [
    ["SELECT * FROM notes ORDER BY id", []], ["SELECT title, score FROM notes WHERE score > ?", [1]], ["SELECT COUNT(*) AS n, SUM(score) AS total FROM notes", []],
    ["SELECT n.title, t.tag FROM notes n JOIN tags t ON t.note = n.id ORDER BY n.id, t.tag", []], ["SELECT name, type FROM sqlite_master ORDER BY name", []],
    ["SELECT * FROM missing", []], ["SELECT 1 AS one, 'two' AS two, NULL AS three, 4.5 AS four", []], ["SELECT length(body) AS n FROM notes WHERE id = 3", []],
    ["WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 5) SELECT x FROM c", []], ["SELECT * FROM notes WHERE title = ?", ["caf\u00e9 \ud83d\ude00"]],
  ].map(([sql, params]) => {
    try {
      return { sql, params, ok: clone(reader.query(id, sql, params)) };
    } catch (error) {
      return { sql, params, error: String(error.message) };
    }
  });
  reader.closeAll();
  rmSync(dir, { recursive: true, force: true });
  writeFileSync(join(out, "database.json"), JSON.stringify({ id, file: file.toString("base64"), queries }));
}

// Whole scenarios on a real JavaScript Workspace (tests/scenario-js.mjs, steps in tests/scenarios.mjs).
const { scenarios } = await import("./scenarios.mjs");
const { runScenario } = await import("./scenario-js.mjs");
const only = process.env.SCENARIO;
const ran = [];
let stepCount = 0;
for (const scenario of scenarios) {
  if (only && scenario.name !== only) continue;
  const trace = await runScenario(scenario);
  stepCount += trace.steps.length;
  ran.push({ name: scenario.name, steps: scenario.steps, trace });
}
if (only) console.log(JSON.stringify(ran[0]?.trace, null, 1));
else writeFileSync(join(out, "scenarios.json"), JSON.stringify(ran));
console.log(ran.length + " scenarios, " + stepCount + " steps");
process.exit(0);
