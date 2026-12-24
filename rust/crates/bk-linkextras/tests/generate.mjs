// Makes tests/golden/*.json.gz: what the JavaScript modules answer to a set of inputs, so that the Rust
// port is held to the same answers. Run from the repository root with Node 24:
//   /opt/homebrew/opt/node@24/bin/node rust/crates/bk-linkextras/tests/generate.mjs [name ...]
// Every file is compact JSON, gzipped (they are large and only the tests read them): `[{ ...input, expect | error }]`. A case that throws records the message.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../../..");
const out = join(here, "golden");
mkdirSync(out, { recursive: true });
const link = (name) => import(join(root, "mobile/link-host", name));
const desktop = (name) => import(join(root, "desktop/desktop", name));
const only = new Set(process.argv.slice(2));
const write = (name, cases) => {
  if (only.size && !only.has(name.split("-")[0])) return;
  // Compressed: the files are large and only ever read by the tests.
  rmSync(join(out, name + ".json"), { force: true });
  writeFileSync(join(out, name + ".json.gz"), gzipSync(JSON.stringify(cases), { level: 9 }));
  console.log(name, cases.length);
};
/** The answer of `run`, or the message it threw. */
const answer = (run) => {
  try {
    return { expect: run() };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
};
const answerAsync = async (run) => {
  try {
    return { expect: await run() };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
};
/** JSON as the Rust side reads it: `undefined` fields gone, no NaN. */
const U = "$undefined";
const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

const generators = {
  async export() {
    const x = await link("chat-export.mjs");
    const team = await desktop("link/team.mjs");
    const at = (hour, minute = 0) => Date.UTC(2026, 11, 4, hour, minute);
    const NOW = at(15);
    const bots = { b1: "Gordie", b2: "Alfie" };
    const people = { owner: "Colt", m_ana: "Ana" };
    const chats = {
      plain: {
        id: "c1", title: "Launch plan: Q1", botId: "b1",
        messages: [
          { role: "user", text: "Plan the launch.", time: at(9, 21), attachments: [{ name: "brief.pdf", path: "/u/brief.pdf" }, { path: "/u/dir/other.txt" }, { path: "/trail/" }, 5] },
          { role: "assistant", text: "Looking at the brief…", interim: true, time: at(9, 22), runId: "r1" },
          { role: "assistant", text: "**Here it is.**\n\n- one\n- two\n\nMEDIA: /out/plan.png\nMEDIA:   C:\\win\\pic.jpg  \nMEDIA:\n", time: at(9, 23), runId: "r1", reactions: [{ actor: "owner", emoji: "👍" }] },
          { role: "command", plain: true, text: "Tools reloaded.", time: at(9, 24) },
          { role: "user", text: "Allow once", receipt: true, answer: { runId: "r1", requestId: "q", kind: "permission", title: "Run" }, time: at(9, 25) },
          { role: "assistant", text: "  [SILENT]  ", time: at(9, 26) },
          { role: "user", text: "Thanks", receipt: true, time: at(9, 27) },
          { role: "user", text: "Free answer", receipt: true, answer: { kind: "text" }, time: at(9, 28) },
          { role: "assistant", text: "Second reply\n\n\n\n\nafter blanks", time: at(23, 59), runId: "r1", botId: "b1" },
          { role: "user", text: "no time" },
          { role: "user", text: "string time", time: "5" },
          { role: "assistant", text: "", time: at(10) },
          { role: "assistant", text: "Floating time", time: 1.5e12 + 0.5 },
        ],
      },
      group: {
        id: "g1", title: "Team   chat\nwith  breaks", botId: "b1", botIds: ["b1", "b2"],
        messages: [
          { role: "user", text: "hello all", time: at(10), author: { memberId: "m_ana", name: "Ana B" } },
          { role: "user", text: "stranger", time: at(10, 1), author: { memberId: "m_gone", name: "  Visitor  " } },
          { role: "user", text: "nameless", time: at(10, 2), author: { memberId: "m_none" } },
          { role: "assistant", text: "from one", botId: "b1", time: at(10, 3), runId: "r2" },
          { role: "assistant", text: "from two", botId: "b2", time: at(10, 4), runId: "r2" },
          { role: "assistant", text: "from a ghost", botId: "gone", time: at(10, 5), runId: "r2" },
          { role: "user", text: "outside agent", from: { name: "Codex" }, time: at(10, 6), runId: "r2" },
          { role: "user", text: "outside nameless", from: {}, botId: "b2", time: at(10, 7) },
          { role: "user", text: "scheduled prompt", time: at(10, 8), runId: "r3" },
          { role: "user", text: "automatic prompt", automatic: true, time: at(10, 9) },
          { role: "user", text: "task prompt", time: at(10, 10), runId: "r4" },
          { role: "user", text: "panel prompt", time: at(10, 11), runId: "r5" },
          { role: "assistant", text: "scheduled reply", time: at(10, 12), runId: "r3", botId: "b1" },
        ],
      },
      cards: {
        id: "c3", title: "", botId: "b2",
        messages: [
          { role: "assistant", text: "Before\n```card\n{\"title\":\"  Weekly   report \"}\n```\nAfter", time: at(11) },
          { role: "assistant", text: "```botkins-card\nnot json\n```", time: at(11, 1) },
          { role: "assistant", text: "````a2ui\n{\"title\":\"x\"}\n```\nstill hidden\n````\nvisible", time: at(11, 2) },
          { role: "assistant", text: "~~~references\n- a\n~~~\n```bighelp-references\n[]\n```\nkept", time: at(11, 3) },
          { role: "assistant", text: "```card\n{\"title\":\"never closed\"}", time: at(11, 4) },
          { role: "assistant", text: "```js\ncode left open", time: at(11, 5) },
          { role: "assistant", text: "```js\ncode\n```\n~~~\nopen tilde\n", time: at(11, 6) },
          { role: "assistant", text: "``` `inline`\nnot a fence", time: at(11, 7) },
          { role: "assistant", text: "", time: at(11, 8), a2uiSurfaces: [
            { components: [{ component: "Text", variant: "h2", text: "Heading here" }, { component: "Text", text: "body" }] },
            { components: [{ component: "Text", text: { "@path": "/user/name" } }], dataModel: { user: { name: "Ada" } } },
            { components: [{ component: "Text", text: { path: "/n/0" } }], dataModel: { n: [42, 7] } },
            { components: [{ component: "Card", title: "  Titled  " }, { component: "Text", text: "second" }] },
            { components: [], recipe: { recipeId: "recipe-x" } },
            { components: [{ component: "Text", text: "x".repeat(200) }] },
            { deleted: true, components: [{ component: "Text", text: "gone" }] },
            {}, null,
            { components: [{ component: "Text", variant: "h6", text: "six" }, { component: "Text", text: { "@path": "/a~1b/c~0d" } }], dataModel: { "a/b": { "c~d": true } } },
          ] },
          { role: "assistant", text: "", time: at(11, 9), actionCard: { title: "Approve the plan?" } },
          { role: "assistant", text: "", time: at(11, 10), actionCard: {} },
          { role: "assistant", text: "from cards only", textFromCards: true, time: at(11, 11) },
          { role: "assistant", text: "run card carrier", time: at(11, 12), runId: "rc" },
          { role: "assistant", text: "second of run", time: at(11, 13), runId: "rc" },
        ],
      },
      small: { id: "s1", title: "Small", botId: "b1", messages: [{ role: "user", text: "hi", time: at(0, 30) }, { role: "assistant", text: "hello", time: at(23, 45) }] },
      empty: { id: "e1", title: "Nothing here", botId: "b1", messages: [] },
      none: { id: "e2", messages: [], botIds: ["b1", "b2"] },
      ghost: { id: "e3", title: "A".repeat(300), botId: "gone", messages: [] },
      main: {
        id: "m1", title: "Main", botId: "b1", main: true, activeFork: "f1",
        forks: [{ id: "f1", name: "Fork 1" }, { id: "f2", name: "Fork 2" }, { id: "f3" }, { id: "f4", name: "Lost" }],
        savedForks: { f2: { botId: "b2", messages: [{ role: "user", text: "in fork 2", time: at(8) }, { role: "assistant", text: "reply 2", time: at(8, 1) }] }, f3: [] },
        messages: [{ role: "user", text: "in fork 1", time: at(9) }, { role: "assistant", text: "reply 1", time: at(9, 1) }],
      },
      alerts: {
        id: "p1", title: "Proactive", botId: "b1", schedules: [{ id: "s", proactive: true }],
        messages: [
          { role: "user", text: "question", time: at(9) },
          { role: "assistant", text: "an alert", alert: true, time: at(9, 1) },
          { role: "assistant", text: "a reply", time: at(9, 2) },
          { role: "user", text: "proactive prompt", proactiveRunId: "x", time: at(9, 3) },
        ],
      },
      csv: {
        id: "c2", title: "Numbers, \"quotes\"", botId: "b1",
        messages: [
          { role: "user", text: "a, b and \"c\"\nsecond line\r\nthird", time: at(10) },
          { role: "assistant", text: "=SUM(A1:A2)", time: at(10, 1) },
          { role: "user", text: "-5", time: at(10, 2) },
          { role: "user", text: "+1.5", time: at(10, 3) },
          { role: "user", text: "@handle", time: at(10, 4) },
          { role: "user", text: "\t tabbed", time: at(10, 5) },
          { role: "user", text: "x", time: at(10, 6), attachments: [{ name: " spaced " }, { name: "a;b" }] },
          { role: "user", text: "＝fullwidth", time: at(10, 7) },
          { role: "user", text: "- dash then text", time: at(10, 8) },
        ],
      },
      markdown: {
        id: "md", title: "Marks", botId: "b1",
        messages: [
          { role: "assistant", text: "# Head\n> quote\n> > deeper\n  ## indented head\n![alt](http://i.png \"t\") ![](http://j.png)\n[label](http://a.b) [http://c.d](http://c.d) [x](<y z>)\n**bold** __under__ *em* _it_ ~~gone~~ `code` snake_case_word 2*3*4\n- [ ] todo\n* [x] done\n+ plus item\n* star item\n***\n- - -\n___\n```\n# kept **as is**\n```\n~~~\n[kept](x)\n~~~\ntext", time: at(12) },
          { role: "assistant", text: "**unterminated *mixed* __text__ and\n**two\nlines**", time: at(12, 1) },
        ],
      },
      tools: {
        id: "t1", title: "Tools", botId: "b1", botIds: ["b1", "b2"],
        messages: [
          { role: "user", text: "go", time: at(13) },
          { role: "assistant", text: "one", botId: "b1", runId: "rt", time: at(13, 1) },
          { role: "assistant", text: "two", botId: "b2", runId: "rt", time: at(13, 2) },
          { role: "assistant", text: "again", botId: "b1", runId: "rt", time: at(13, 3) },
          { role: "assistant", text: "", botId: "b1", runId: "rq", time: at(13, 4) },
          { role: "assistant", text: "other", runId: "none", time: at(13, 5) },
        ],
      },
    };
    const runs = [
      { id: "r1", chatId: "c1", steps: [{ id: "s1", name: "bash", label: "ls -la ~/launch", status: "done" }, { id: "s2", name: "report_intent", label: "Planning" }, { id: "s3", name: "web_fetch", label: "https://example.com", status: "failed" }] },
      { id: "r2", chatId: "g1" },
      { id: "r3", chatId: "g1", scheduleId: "s1" }, { id: "r4", chatId: "g1", taskId: "t" }, { id: "r5", chatId: "g1", panelId: "p" },
      { id: "rc", chatId: "c3", cards: [{ title: "Run card" }, {}, { title: "  second   card " }] },
      { id: "rt", chatId: "t1", steps: [{ name: "bash", label: "ls", botId: "b1" }, { name: "web", label: "web", status: "Done", botId: "b2" }, { name: "Think" }, { name: "  ToolSearch " }, { name: "x".repeat(80), label: "x".repeat(80) }, { name: "same", label: "same", status: "running" }, { name: "n", label: "l".repeat(200), status: 5 }, { name: "nobot", label: "all bots" }, null, { name: "" }, { name: 5 }, { name: "task_complete" }] },
      { id: "rq", chatId: "t1", steps: [{ name: "quiet", label: "q" }] },
    ];
    const cases = [];
    const names = { bots, people };
    const add = (chat, extra = {}, formats = ["md", "txt", "csv"]) => {
      const { hideAlerts, ...context } = { ...extra };
      const base = { chat, names, runs, now: NOW, timeZone: "America/Chicago", ...context };
      if (hideAlerts !== undefined) base.hideAlerts = hideAlerts;
      const ctx = {
        botName: (id) => bots[id] ?? "",
        personName: (id) => people[id] ?? "",
        runs,
        timeZone: base.timeZone,
        includeTools: base.includeTools,
        fork: base.fork,
        now: base.now,
        ...(hideAlerts !== undefined && { redact: (conversation) => team.withoutProactiveAlerts(conversation, hideAlerts) }),
      };
      formats.forEach((format, position) => {
        cases.push({ ...base, format, ...answer(() => {
          const file = x.chatExport(chat, { format, ...ctx });
          // The transcript is the same for every format: kept with the first one only.
          return plain({ name: file.name, text: file.text, mime: file.mime, ...(position === 0 && { transcript: file.transcript }) });
        }) });
      });
    };
    for (const [name, chat] of Object.entries(chats)) {
      if (name === "small") continue;
      add(chat);
      if (["plain", "group", "tools", "csv"].includes(name)) add(chat, { includeTools: true });
    }
    for (const zone of ["UTC", "Asia/Kolkata", "America/St_Johns", "Pacific/Auckland", "Europe/London", "Asia/Kathmandu", "+05:30", "-0800", "America/Chicago", "Australia/Lord_Howe"]) add(chats.small, { timeZone: zone }, ["md"]);
    for (const fork of ["f1", "F2", "fork 2", "f3", "f4", "nope", " f2 ", "", null, "f".repeat(100)]) add(chats.main, { fork }, ["txt"]);
    add(chats.plain, { fork: "f1" }, ["md"]);
    add(chats.alerts, { hideAlerts: true });
    add(chats.alerts, { hideAlerts: false });
    add(chats.main, { fork: "f2", hideAlerts: false }, ["md"]);
    add({ id: "x", messages: "nope" }, {}, ["md"]);
    add({ id: "x" }, {}, ["md"]);
    add(chats.plain, { now: 1e12 }, ["csv"]);
    // transcriptOf alone, with its timezone-less default being the machine's: only checked when given.
    // Options, names and helpers.
    const helpers = [];
    const same = (fn, ...args) => helpers.push({ fn, args, ...answer(() => plain(x[fn](...args))) });
    for (const options of [undefined, null, [], {}, { format: "csv" }, { format: "pdf" }, { format: null }, { format: 5 }, { fork: "  f1 " }, { fork: "" }, { fork: "  " }, { fork: 5 }, { fork: "x".repeat(257) }, { fork: "x".repeat(256) }, { includeTools: true }, { includeTools: false }, { includeTools: "yes" }, { includeTools: null }, { timeZone: "Asia/Tokyo" }, { timeZone: "Mars/Base" }, { timeZone: null }, { timeZone: 5 }, { format: "txt", fork: null, includeTools: true, timeZone: "UTC", extra: 1 }]) same("exportOptions", options);
    for (const value of ["America/Chicago", "utc", "UTC", "Etc/GMT+5", "america/chicago", "Asia/Kolkata", "", "x", null, 5, "+01:00", "+25:00", "US/Pacific", "EST5EDT", "GMT"]) same("validTimeZone", value);
    for (const title of ["Launch plan: Q1", "  --Crème brûlée & café!!  ", "日本語のタイトル", "", null, undefined, 5, "a".repeat(80), "x".repeat(59) + "-yy", "İstanbul ǅ ﬁ ① ㎏", "emoji 😀 test", "a---b", "ÀÉÎÕÜ"]) same("slugOf", title);
    for (const markdown of ["", "plain", "## Title\n> quoted\nSee [the doc](https://x.y), `code` and _this_.\n```js\nconst **a** = 1;\n```", "   ## indented\n\t> tab quote", "![a](u) ![](v) [l](u 't') [u](u)", "**a** and **b**", "*a*b* x *c*", "_a_b_ _c_", "~~x~~ ~~ y~~", "- [X] big\n  * [ ] nested\n    + plus", "***\n* * *\n_ _ _\n-- -\n---", "a\n\n\n\nb", "\n\n  lead and trail  \n\n", "``` js\ncode\n```tilde\n~~~\n~~~", "snake_case_word and 2*3*4", "[x](http://a)(b)", "[a]\n(b)", "tab\tline\u2028sep", 5, null]) same("plainText", markdown);
    for (const value of ["", "plain", "a,b", "say \"hi\"", "line\nbreak", "cr\rhere", " lead", "trail ", "=1+1", "+1", "-1", "-1.5", "+x", "@a", "\t", "\tx", " =x", "  \t=x", "\u00a0=x", "\u3000-y", "＝x", "＋x", "－x", "＠x", "12", "1.", ".5", "-", "0", "x=1", "'quoted'", "\"", "ü"]) same("csvCell", value);
    for (const value of [null, undefined, 5, false]) same("csvCell", value);
    for (const surface of [undefined, null, {}, { components: "x" }, { components: [null, 5, { component: "Text" }] }, { components: [{ component: "Text", text: { "@path": "a/b" } }], dataModel: { a: { b: "slash-less" } } }, { components: [{ component: "Text", text: { "@path": "/n" } }], dataModel: { n: 5 } }, { components: [{ component: "Text", text: { "@path": "/n" } }], dataModel: { n: true } }, { components: [{ component: "Text", text: { "@path": "/n", path: "/m" } }], dataModel: { n: "n", m: "m" } }, { components: [{ component: "Text", text: [] }], dataModel: [] }, { components: [{ component: "Text", variant: "h1", text: "  " }, { component: "Text", text: "second" }] }, { components: [{ component: "Text", variant: "h5", text: "H5" }] }, { components: [{ component: "Text", variant: "h0", text: "no" }, { component: "Text", variant: "H1", text: "no2" }] }, { components: [{ title: 5 }, { title: "  " }], recipe: { recipeId: 7 } }, { recipe: { recipeId: "r".repeat(100) } }, { components: [{ component: "Text", text: "y".repeat(121) }] }]) same("cardTitle", surface);
    const times = [0, 1, 1e12, 1.7e12, 1764813660000, -86400000, 1e11 + 0.9, 2e12, 1704067199999, 1730000000000, 1743296400000, 1762060800000];
    for (const zone of ["UTC", "America/Chicago", "Asia/Kolkata", "America/St_Johns", "Australia/Lord_Howe", "Pacific/Chatham", "+05:30", "Europe/Dublin", "America/Sao_Paulo", "Asia/Kathmandu"]) for (const ms of times) same("timeIn", ms, zone);
    write("export", cases);
    write("export-helpers", helpers);
  },

  /** Sections and pins: a team, some chats and a list of calls. Ids that are made on the way are named @1, @2… */
  async sections() {
    const { ChatSections } = await link("chat-sections.mjs");
    const { MessagePins } = await link("message-pins.mjs");
    const day = Date.UTC(2026, 11, 4);
    const chats = [
      { id: "c1", title: "Launch plan", botId: "b1", messages: [{ role: "user", text: "Ship the Thing", time: day }, { role: "assistant", text: "Done with ALPHA", time: day + 1 }, { role: "assistant", text: "[SILENT]", time: day + 2 }] },
      { id: "c2", title: "Groceries", botId: "b2", createdBy: "m_ana", messages: [{ role: "user", text: "milk", time: day }, { role: "assistant", text: "[SILENT] secret needle", time: day + 1 }, { role: "assistant", text: "needle in a silent reply", silent: true, time: day + 2 }] },
      { id: "c3", title: "Team", botId: "b1", botIds: ["b1", "b2"], createdBy: "m_bob", messages: [{ role: "user", text: "needle", time: day }] },
      { id: "c4", title: "Empty", botId: "b1", createdBy: "m_ana" },
      { id: "m1", title: "Main", botId: "b1", main: true, activeFork: "f1", forks: [{ id: "f1", name: "One" }, { id: "f2", name: "Two" }], savedForks: { f2: { messages: [{ role: "user", text: "fork two", time: day }] } }, messages: [{ role: "user", text: "main message with a longer text that goes past the preview " + "x".repeat(300), time: day }, { role: "assistant", text: "", time: day + 5 }] },
    ];
    const team = { chats: { c1: ["m_ana"], c3: ["m_ana"] }, views: { m_ana: { chatSections: { list: [{ id: "cs_old", name: "Old", filters: { keywords: ["milk"] } }, { id: 5, name: "bad" }], of: { c2: "cs_old", c4: "cs_gone" } }, seen: { c2: 1 } }, owner: { messagePins: { c1: [{ index: 0, preview: "Ship the Thing", time: day, pinnedAt: 1 }, { index: -1, preview: "x", pinnedAt: 1 }, { index: 1, preview: "dup", pinnedAt: 1 }, { index: 1, preview: "dup again", pinnedAt: 2 }, { index: 2, preview: "bad", pinnedAt: "x" }] } } } };
    const scenarios = [];
    const run = async (name, ops, chatList = chats, start = team) => {
      let held = structuredClone(start);
      const made = [];
      const mapIn = (value) => {
        if (value === U) return undefined;
        if (typeof value === "string" && /^@\d+$/.test(value)) return made[+value.slice(1) - 1] ?? value;
        return Array.isArray(value) ? value.map(mapIn) : value;
      };
      const mapOut = (value) => {
        let text = JSON.stringify(value ?? null);
        made.forEach((id, index) => (text = text.split(JSON.stringify(id)).join(JSON.stringify("@" + (index + 1)))));
        return text;
      };
      const sections = new ChatSections({ team: () => held, setTeam: (next) => (held = next), chats: () => chatList });
      const pins = new MessagePins({ team: () => held, setTeam: (next) => (held = next), chats: () => chatList });
      const steps = [];
      for (const op of ops) {
        const args = mapIn(op.args ?? []);
        let result;
        try {
          if (op.call === "add") {
            const id = sections.add(...args);
            made.push(id);
            result = { expect: "@" + made.length };
          } else if (op.call === "matches") {
            result = { expect: JSON.parse(mapOut(sections.matches(chatList))) };
          } else if (op.call === "pin") {
            result = { expect: pins.set(...args) ?? null };
          } else {
            result = { expect: sections[op.call](...args) ?? null };
          }
        } catch (error) {
          result = { error: String(error?.message ?? error) };
        }
        // The time a pin was made is the one thing that differs between runs.
        const after = JSON.parse(mapOut(held), (key, value) => (key === "pinnedAt" && typeof value === "number" && value > 1e12 ? "$now" : value));
        steps.push({ ...op, ...result, team: after });
      }
      scenarios.push({ name, chats: chatList, team: start, steps });
    };
    const f = (keywords, botIds) => ({ ...(keywords && { keywords }), ...(botIds && { botIds }) });
    await run("owner sections", [
      { call: "add", args: ["owner", "Work"] },
      { call: "add", args: ["owner", "  Home  ", f(["milk", "MILK", "Milk "]), "c1"] },
      { call: "add", args: ["owner", "Home"] },
      { call: "add", args: ["owner", "work"] },
      { call: "add", args: ["owner", "Needle", f(["Needle"])] },
      { call: "add", args: ["owner", "Bots", f(undefined, ["b2"])] },
      { call: "add", args: ["owner", "Both", f(["alpha"], ["b1"])] },
      { call: "add", args: ["owner", "Gone chat", U, "nope"] },
      { call: "add", args: ["owner", "Not mine", U, "c2"] },
      { call: "add", args: ["owner", "Empty filters", {}] },
      { call: "add", args: ["owner", "Bad filters", []] },
      { call: "add", args: ["owner", "Bad filters 2", "x"] },
      { call: "add", args: ["owner", "Bad filters 3", null] },
      { call: "add", args: ["owner", "Too many", f(Array.from({ length: 41 }, (_, i) => "k" + i))] },
      { call: "add", args: ["owner", "Forty", f(Array.from({ length: 40 }, (_, i) => "k" + i))] },
      { call: "add", args: ["owner", "Long keyword", f(["x".repeat(161)])] },
      { call: "add", args: ["owner", "Ctrl", f(["a\u0001b"])] },
      { call: "add", args: ["owner", "Agents", f(undefined, Array.from({ length: 201 }, (_, i) => "b" + i))] },
      { call: "add", args: ["owner", "Bad bots", f(undefined, "b1")] },
      { call: "add", args: ["owner", "Bad bot item", f(undefined, [5])] },
      { call: "add", args: ["owner", ""] },
      { call: "add", args: ["owner", "x".repeat(41)] },
      { call: "add", args: ["owner", "x".repeat(40)] },
      { call: "add", args: ["owner", 5] },
      { call: "add", args: ["owner", "tab\there"] },
      { call: "matches" },
      { call: "rename", args: ["owner", "@1", "Job"] },
      { call: "rename", args: ["owner", "@1", "home"] },
      { call: "rename", args: ["owner", "@1", "JOB", f(["x"])] },
      { call: "rename", args: ["owner", "@1", "Job", null] },
      { call: "rename", args: ["owner", "@1", "Job", {}] },
      { call: "rename", args: ["owner", "nope", "Job"] },
      { call: "rename", args: ["owner", "@2", "Home 2", f(["milk"])] },
      { call: "set", args: ["owner", "c1", "@1"] },
      { call: "set", args: ["owner", "c1", "nope"] },
      { call: "set", args: ["owner", "c1", null] },
      { call: "set", args: ["owner", "c2", "@1"] },
      { call: "set", args: ["owner", "zzz", "@1"] },
      { call: "set", args: ["owner", 5, "@1"] },
      { call: "set", args: ["owner", "m1", "@2"] },
      { call: "set", args: ["owner", "c1", "@2"] },
      { call: "order", args: ["owner", ["@3", "@1", "@3", 5, "nope"]] },
      { call: "order", args: ["owner", "nope"] },
      { call: "order", args: ["owner", []] },
      { call: "remove", args: ["owner", "@2"] },
      { call: "remove", args: ["owner", "@2"] },
      { call: "remove", args: ["owner", U] },
      { call: "matches" },
    ]);
    await run("a member", [
      { call: "add", args: ["m_ana", "Mine"] },
      { call: "add", args: ["m_ana", "Shopping", f(["milk"]), "c2"] },
      { call: "add", args: ["m_ana", "Old"] },
      { call: "add", args: ["m_ana", "Team", f(["needle"]), "c3"] },
      { call: "add", args: ["m_ana", "Not invited", U, "c1"] },
      { call: "add", args: ["m_bob", "Bob's", f(["needle"], ["b2"])] },
      { call: "set", args: ["m_ana", "c1", "@1"] },
      { call: "set", args: ["m_ana", "c4", "@1"] },
      { call: "set", args: ["m_bob", "c2", "@5"] },
      { call: "matches" },
      { call: "remove", args: ["m_ana", "cs_old"] },
      { call: "rename", args: ["m_ana", "cs_old", "Renamed"] },
    ]);
    await run("sections beyond the limit", [...Array.from({ length: 31 }, (_, i) => ({ call: "add", args: ["owner", "S" + i] })), { call: "matches" }]);
    await run("pins", [
      { call: "pin", args: ["owner", "c1", 0, true, day] },
      { call: "pin", args: ["owner", "c1", 0, true, day] },
      { call: "pin", args: ["owner", "c1", 0, true, day + 99] },
      { call: "pin", args: ["owner", "c1", 0, true] },
      { call: "pin", args: ["owner", "c1", 1, true, null] },
      { call: "pin", args: ["owner", "c1", 1, true, "x"] },
      { call: "pin", args: ["owner", "c1", 1, true, "x"] },
      { call: "pin", args: ["owner", "c1", 2, true] },
      { call: "pin", args: ["owner", "c1", 3, true] },
      { call: "pin", args: ["owner", "c1", -1, true] },
      { call: "pin", args: ["owner", "c1", 0.5, true] },
      { call: "pin", args: ["owner", "c1", "0", true] },
      { call: "pin", args: ["owner", "c1", 0, "yes"] },
      { call: "pin", args: ["owner", "c1", 0, null] },
      { call: "pin", args: ["owner", "c1", 0, true, day, "f1"] },
      { call: "pin", args: ["owner", "c1", 0, true, U, null] },
      { call: "pin", args: ["owner", "c1", 0, true, U, ""] },
      { call: "pin", args: ["owner", "c1", 0, true, U, 5] },
      { call: "pin", args: ["owner", "m1", 0, true] },
      { call: "pin", args: ["owner", "m1", 0, true, day, "f1"] },
      { call: "pin", args: ["owner", "m1", 0, true, day, "f2"] },
      { call: "pin", args: ["owner", "m1", 0, true, U, "f9"] },
      { call: "pin", args: ["owner", "m1", 1, true] },
      { call: "pin", args: ["owner", "m1", 0, false, day + 1] },
      { call: "pin", args: ["owner", "m1", 0, false, U, "f2"] },
      { call: "pin", args: ["owner", "m1", 0, false] },
      { call: "pin", args: ["owner", "m1", 0, false] },
      { call: "pin", args: ["owner", "c1", 0, false, "x"] },
      { call: "pin", args: ["owner", "c1", 0, false, day + 1] },
      { call: "pin", args: ["owner", "c1", 0, false, day] },
      { call: "pin", args: ["owner", "nope", 0, true] },
      { call: "pin", args: ["owner", 5, 0, true] },
      { call: "pin", args: ["m_ana", "c2", 0, true, day] },
      { call: "pin", args: ["m_ana", "c1", 0, true, day] },
      { call: "pin", args: ["m_ana", "c3", 0, true] },
      { call: "pin", args: ["m_bob", "c3", 0, true] },
      { call: "pin", args: ["m_bob", "c1", 0, true] },
      { call: "pin", args: ["m_ana", "c4", 0, true] },
    ]);
    write("sections", scenarios);
  },

  async reactions() {
    const { setReaction } = await link("message-reactions.mjs");
    const emojis = ["👍", "❤️", "👨‍👩‍👧‍👦", "🇺🇸", "1️⃣", "©", "a", "ab", "", " ", "👍👍", "😀 ", "🏳️‍🌈", "👍🏽", "‼️", "#️⃣", "🙂‍↔️", null, undefined, 5, "✔", "™️", "☺", "x".repeat(40), "🧑‍💻", "\u{1F44D}\u{FE0E}"].map((e) => (typeof e === "string" ? e.replace(/\\u\{([0-9A-F]+)\}/g, (_, h) => String.fromCodePoint(parseInt(h, 16))) : e));
    const cases = [];
    const message = () => ({ role: "assistant", text: "hi", time: 1 });
    for (const emoji of emojis) {
      for (const writeId of [undefined, null, "w-1", "", 5, "x".repeat(200)]) {
        const m = message();
        const start = plain(m);
        cases.push({ start, emoji: emoji ?? null, actor: "owner", writeId: writeId === undefined ? U : writeId, ...answer(() => ({ result: setReaction(m, emoji, "owner", writeId), message: plain(m) })) });
      }
    }
    // Several people and several rounds on one message.
    const m = message();
    const rounds = [["👍", "owner", undefined], ["👍", "m_ana", undefined], ["❤️", "owner", "w1"], ["👍", "owner", "w2"], ["👍", "owner", "w2"], ["❤️", "owner", "w1"], ["🎉", "m_ana", "w3"], ["🎉", "m_ana", "w3"], ["🎉", "m_ana", "w4"], ["👍", "m_bob", undefined], ["👍", "m_bob", undefined]];
    for (const [emoji, actor, writeId] of rounds) {
      cases.push({ start: plain(m), emoji, actor, writeId: writeId === undefined ? U : writeId, ...answer(() => ({ result: setReaction(m, emoji, actor, writeId), message: plain(m) })) });
    }
    write("reactions", cases);
  },

  async typing() {
    const { ChatTyping } = await link("typing.mjs");
    const names = { owner: "Colt", m_ana: "Ana", m_bob: "" };
    const ops = [
      { call: "set", args: ["c1", "owner", "host", true] },
      { call: "set", args: ["c1", "owner", "host", true], advance: 1000 },
      { call: "set", args: ["c1", "m_ana", "d1", true], advance: 10 },
      { call: "set", args: ["c1", "m_ana", "d2", true] },
      { call: "snapshot" }, { call: "rawIds" },
      { call: "set", args: ["c2", "m_bob", "d3", true] },
      { call: "set", args: ["c1", "m_ana", "d1", false] },
      { call: "snapshot" },
      { call: "set", args: ["c1", "m_ana", "d2", false] },
      { call: "set", args: ["c1", "m_ana", "d2", false] },
      { call: "set", args: ["c1", "m_ana", "d2", "yes"] },
      { call: "set", args: ["c1", "m_ana", "d2", 1] },
      { call: "set", args: ["", "m_ana", "d2", true] },
      { call: "set", args: [5, "m_ana", "d2", true] },
      { call: "set", args: ["x".repeat(201), "m_ana", "d2", true] },
      { call: "set", args: ["x".repeat(200), "m_ana", "d2", true] },
      { call: "set", args: ["c1", "", "d2", true] },
      { call: "set", args: ["c1", "m_ana", "", true] },
      { call: "set", args: ["c1", null, "d2", true] },
      { call: "snapshot" },
      { call: "sweep" },
      { call: "sweep", advance: 4990 },
      { call: "snapshot" },
      { call: "sweep", advance: 10 },
      { call: "snapshot" },
      { call: "set", args: ["c1", "owner", "host", true] },
      { call: "set", args: ["c1", "m_ana", "d1", true] },
      { call: "set", args: ["c3", "m_ana", "d1", true] },
      { call: "set", args: ["c3", "m_bob", "d1", true] },
      { call: "clearPerson", args: ["c1", "m_ana"] },
      { call: "clearPerson", args: ["c1", "m_ana"] },
      { call: "clearPerson", args: ["", "m_ana"] },
      { call: "clearPerson", args: ["c1", ""] },
      { call: "snapshot" },
      { call: "clearChat", args: ["c3"] },
      { call: "clearChat", args: ["c3"] },
      { call: "clearChat", args: [""] },
      { call: "set", args: ["c4", "m_ana", "dx", true] },
      { call: "set", args: ["c5", "m_ana", "dx", true] },
      { call: "set", args: ["c5", "owner", "dy", true] },
      { call: "forgetSource", args: ["dx"] },
      { call: "forgetSource", args: ["dx"] },
      { call: "forgetSource", args: [""] },
      { call: "snapshot" },
      { call: "forgetPerson", args: ["owner"] },
      { call: "forgetPerson", args: ["owner"] },
      { call: "forgetPerson", args: [""] },
      { call: "snapshot" },
      { call: "set", args: ["c1", "owner", "host", true] },
      { call: "set", args: ["c1", "owner", "d9", true] },
      { call: "set", args: ["c1", "m_ana", "d8", true] },
      { call: "set", args: ["c1", "owner", "d9", false] },
      { call: "snapshot" }, { call: "rawIds" },
      { call: "set", args: ["c1", "owner", "host", true], advance: 4999 },
      { call: "snapshot" },
      { call: "snapshot", advance: 1 },
      { call: "rawIds" },
    ];
    let clock = 1_000_000;
    let changed = 0;
    const typing = new ChatTyping({ changed: () => changed++, now: () => clock, sweepMs: 0 });
    const steps = [];
    for (const op of ops) {
      if (op.advance) clock += op.advance;
      let result;
      if (op.call === "snapshot") result = typing.snapshot(new Map(Object.entries(names)));
      else if (op.call === "rawIds") result = typing.rawIds();
      else if (op.call === "set") result = typing.set({ chatId: op.args[0], personId: op.args[1], sourceId: op.args[2], typing: op.args[3] });
      else result = typing[op.call](...(op.args ?? []));
      steps.push({ ...op, expect: plain(result), changed });
    }
    write("typing", [{ names, ops: steps }]);
  },

  async uploads() {
    const { safeName, inertName } = await link("uploads.mjs");
    const names = ["", "a.txt", "../../etc/passwd", "..\\..\\win.ini", "dir/sub/file.png", "C:\\Users\\me\\pic.jpg", "  spaced  ", ".hidden", "...dots...", "trail. . ", "name.", "a<b>c:d\"e|f?g*h", "con", "CON.txt", "nul.tar.gz", "com1", "COM9.log", "lpt0", "lpt10", "prn.", "aux.x.y", "ctrl\u0000\u001f\u007fchars", "tab\tname", "new\nline", "é", "e\u0301", "Å", "日本語.txt", "emoji😀.png", "x".repeat(121), "x".repeat(120), "x".repeat(130) + ".png", "x".repeat(118) + ".txt", "y".repeat(110) + "." + "z".repeat(25), "😀".repeat(70), ".png", "..", ".", "/", "\\", "file/", "file\\", "a\u2028b", "con\u2028x", "page.html", "PAGE.HTM", "x.xhtml", "x.xht", "pic.svg", "pic.SVGZ", "a.js", "a.mjs", "a.cjs", "a.json", "html", "notes.html.txt", "x".repeat(118) + ".html", "x".repeat(130) + ".js", null, undefined, 5, true, {}, []];
    const types = [undefined, null, "", "text/plain", "text/html", "TEXT/HTML; charset=utf-8", " text/html ", "image/svg+xml", "image/svg+xmlx", "application/xhtml+xml", "application/javascript", "text/javascript", "application/x-javascript", "text/x-ecmascript", "application/ecmascript", "text/htmlx", "text/html-ish", "image/png", 5];
    const cases = [];
    for (const name of names) {
      cases.push({ fn: "safeName", name: name === undefined ? U : name, ...answer(() => safeName(name)) });
      for (const type of types.slice(0, 4)) cases.push({ fn: "inertName", name: name === undefined ? U : name, type: type === undefined ? U : type, ...answer(() => inertName(name, type)) });
    }
    for (const type of types) for (const name of ["x", "x.png", "x.html"]) cases.push({ fn: "inertName", name, type: type === undefined ? U : type, ...answer(() => inertName(name, type)) });
    write("uploads", cases);
  },

  /** Row deltas: random changes made to a part, sent as the JavaScript sends them, and applied by the phone's own code. */
  async deltas() {
    const d = await link("run-step-delta.mjs");
    const require = createRequire(join(root, "desktop/package.json"));
    const esbuild = require("esbuild");
    // The phone's own functions that apply a patch (mobile/src/link/client.ts), as they are in the source.
    const source = readFileSync(join(root, "mobile/src/link/client.ts"), "utf8");
    const from = source.indexOf("function patchedRows");
    const endOfPage = source.indexOf("\n}\n", source.indexOf("function patchedChatPage")) + 3;
    const client = esbuild.transformSync(source.slice(from, endOfPage) + "\nexport { patchedRows, patchedRun, patchedChatPage };", { loader: "ts", format: "esm" }).code;
    const { patchedRows, patchedRun, patchedChatPage } = await import("data:text/javascript;base64," + Buffer.from(client).toString("base64"));
    let seed = 20260714;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const int = (n) => Math.floor(rand() * n);
    const pick = (list) => list[int(list.length)];
    const chance = (p) => rand() < p;
    const sha = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);
    const text = (n) => "t".repeat(n);
    const textSmall = text;
    const words = ["alpha", "beta", "gamma", "délta", "ε", "😀", "x".repeat(50)];
    // ----- row makers
    const chatRow = (id) => ({ id, title: pick(words), botId: pick(["b1", "b2"]), time: 1000 + int(9000), ...(chance(0.4) && { unread: true }), ...(chance(0.5) && { context: { tokens: int(1000) } }), ...(chance(0.2) && { last: { text: pick(words) } }) });
    const summary = (id) => ({ id, chatId: pick(["c1", "c2"]), status: pick(["Working", "Working", "Done", "Failed"]), time: 5000 + int(500), title: pick(words) });
    const step = (id) => {
      const kind = int(8);
      return {
        id, name: pick(["bash", "read", "ask_user", "Bash", "web_fetch", "ask", "powershell"]), status: pick(["Running", "Done", "Done"]), started: int(100000),
        ...(kind === 0 && { input: text(380 + int(60)) }),
        ...(kind === 1 && { output: text(405) }),
        ...(kind === 2 && { input: JSON.stringify({ command: "sleep 9", run_in_background: true }) + " ".repeat(380) }),
        ...(kind === 3 && { input: JSON.stringify({ command: "sleep 9", mode: "async" }), output: "ok" }),
        ...(kind === 4 && { input: text(30), output: text(30) }),
        ...(kind === 5 && { input: "x".repeat(401), output: "y".repeat(10), background: chance(0.5) }),
        ...(kind === 6 && { label: pick(words) }),
      };
    };
    const message = (n) => ({ role: n % 2 ? "assistant" : "user", text: pick(words) + n, time: 100 + n, ...(chance(0.2) && { runId: "r" + int(3) }) });
    const idsFor = (prefix, n) => Array.from({ length: n }, (_, i) => prefix + i);
    const shuffle = (list) => { const copy = [...list]; for (let i = copy.length - 1; i > 0; i--) { const j = int(i + 1); [copy[i], copy[j]] = [copy[j], copy[i]]; } return copy; };
    /** Random edits to a list of rows keyed by id. */
    const mutateRows = (rows, make, prefix) => {
      let next = rows.map((row) => (chance(0.2) ? make(row.id) : row));
      if (chance(0.4)) next = next.filter(() => !chance(0.25));
      if (chance(0.5)) for (let i = int(3); i > 0; i--) next.push(make(prefix + "n" + int(1000) + "_" + i));
      if (chance(0.25) && next.length > 1) next.splice(int(next.length), 0, make(prefix + "ins" + int(1000)));
      if (chance(0.2)) next = shuffle(next);
      const seen = new Set();
      return next.filter((row) => (seen.has(row.id) ? false : seen.add(row.id)));
    };
    const cases = [];
    const record = ({ kind, light, prev, next, applyCheck }) => {
      const prevPart = { v: 1, json: JSON.stringify(prev) };
      const nextPart = { v: 2, json: JSON.stringify(next) };
      const call = (part, previous, ack) => {
        if (kind === "chats") return d.chatRowsFor(part, previous, ack);
        if (kind === "summaries") return d.runRowsFor(part, true, previous, ack);
        if (kind === "steps") return d.runRowsFor(part, false, previous, ack);
        return d.chatPageFor(part, previous, ack, light);
      };
      const first = call(prevPart, undefined, undefined);
      const second = call(nextPart, first.snapshot, 1);
      const stale = call({ v: 3, json: nextPart.json }, first.snapshot, 9);
      const fullNext = call({ v: 4, json: nextPart.json }, undefined, undefined);
      const describe = (delivery, full) => ({
        ...(delivery.json === undefined ? { none: true } : delivery.json === full ? { whole: true } : { patch: delivery.json }),
        ...(delivery.progress !== undefined && { progress: !!delivery.progress }),
        snapshot: !!delivery.snapshot,
      });
      const fullText = fullNext.json;
      const expect = { first: { sha: sha(first.json), len: Buffer.byteLength(first.json), snapshot: !!first.snapshot }, whole: sha(fullText), second: describe(second, fullText), stale: describe(stale, fullText) };
      // The phone applies the patch to what it held and gets what the host holds.
      if (second.json !== undefined && second.json !== fullText && applyCheck) {
        const patch = JSON.parse(second.json);
        const result = applyCheck(JSON.parse(first.json), patch, JSON.parse(fullText));
        if (!result) throw new Error("the phone could not apply " + second.json.slice(0, 200));
      }
      cases.push({ kind, light: !!light, prev, next, expect });
    };
    const sameRows = (got, want) => JSON.stringify(got) === JSON.stringify(want);
    const rowsApply = (field) => (held, patch, whole) => {
      const rows = patchedRows(field ? held[field] : held, patch);
      return rows && sameRows(rows, field ? whole[field] : whole);
    };
    // ----- chats and summaries
    for (let round = 0; round < 14; round++) {
      const rows = idsFor("c", int(12) + 1).map(chatRow);
      const prev = rows;
      const next = chance(0.15) ? rows.map((row) => ({ ...row, context: { tokens: int(10) } })) : mutateRows(rows, chatRow, "c");
      record({ kind: "chats", prev, next, applyCheck: (held, patch, whole) => patch.patch === "chats" ? rowsApply()(held.map((row) => row), patch, whole.map(({ context: _c, ...rest }) => rest)) || rowsApply()(held, patch, whole) : true });
    }
    const odd = [[{ id: "a" }, { id: "a" }], [{ id: "a" }, { id: "" }], [{ id: 5 }], [null], [], "not rows", { id: "a" }, [{ id: "a", context: 1 }, { id: "b" }]];
    for (const bad of odd) { record({ kind: "chats", prev: bad, next: [{ id: "z" }] }); record({ kind: "chats", prev: [{ id: "z" }], next: bad }); }
    for (let round = 0; round < 12; round++) {
      const rows = idsFor("r", int(8) + 1).map(summary);
      const next = mutateRows(rows, summary, "r");
      // Only running runs moving on: progress, not news.
      const working = rows.map((row) => (row.status === "Working" ? { ...row, time: row.time + 1 } : row));
      record({ kind: "summaries", prev: rows, next, applyCheck: rowsApply() });
      record({ kind: "summaries", prev: rows, next: chance(0.5) ? working : rows, applyCheck: rowsApply() });
    }
    // ----- steps of a run
    const run = (id, steps, more = {}) => ({ id, chatId: "c1", status: "Working", time: 1, title: pick(words), ...more, steps });
    for (let round = 0; round < 22; round++) {
      const steps = idsFor("s", int(5) + 1).map(step);
      const prev = run("run1", steps, chance(0.3) ? { agents: [{ id: "s1", name: "helper", spec: { big: 1 }, messages: [{ text: "m" }], queued: [1], held: true }, { id: "other", name: "plain" }] } : {});
      let next = { ...prev, steps: mutateRows(steps, step, "s") };
      if (chance(0.2)) next = { ...next, title: "changed" };
      if (chance(0.1)) next = { ...next, status: "Done" };
      if (chance(0.1)) next = { ...next, id: "run2" };
      if (chance(0.15)) next = { ...next, teamwork: [{ id: "t1", steps: [step("ts1"), step("ts2")] }, { id: "t2" }] };
      record({ kind: "steps", light: true, prev, next, applyCheck: (held, patch, whole) => {
        const rebuilt = patchedRun(held, patch);
        return rebuilt && sameRows(rebuilt.steps, whole.steps) && sameRows(Object.entries(rebuilt).filter(([k]) => k !== "steps").sort(), Object.entries(whole).filter(([k]) => k !== "steps").sort());
      } });
    }
    for (const bad of [{ id: "r", status: "Done", steps: [] }, { id: 5, status: "Working", steps: [] }, { id: "r", status: "Working" }, { id: "r", status: "Working", steps: [{ id: "a" }, { id: "a" }] }, null, [], { id: "r", status: "Working", steps: [], agents: [{ id: "a", spec: 1 }] }]) {
      record({ kind: "steps", prev: bad, next: run("r", [step("s1")]) });
      record({ kind: "steps", prev: run("r", [step("s1")]), next: bad });
    }
    // ----- a chat's page
    const page = (from, count, more = {}) => ({ id: "c1", from, total: from + count, messages: Array.from({ length: count }, (_, i) => message(from + i)), runs: idsFor("r", int(3)).map((id) => ({ id, status: "Done", steps: chance(0.5) ? [step(id + "s")] : [] })), ...more });
    for (let round = 0; round < 24; round++) {
      const count = int(6) + 1;
      const prev = page(int(20), count, { ...(chance(0.3) && { activeFork: "f1" }), ...(chance(0.3) && { layout: "l" }), ...(chance(0.3) && { todos: [{ id: "t", text: "x" }] }), ...(chance(0.3) && { pane: { kind: "p" } }) });
      let next = JSON.parse(JSON.stringify(prev));
      if (chance(0.5)) next.messages.push(...Array.from({ length: int(4) }, (_, i) => message(next.total + i)));
      if (chance(0.5) && next.messages.length) next.messages[int(next.messages.length)] = { ...message(9), role: "user" };
      if (chance(0.2)) { const drop = int(next.messages.length + 1); next.messages = next.messages.slice(drop); next.from += drop; }
      next.total = next.from + next.messages.length;
      if (chance(0.3)) next.runs = mutateRows(next.runs, (id) => ({ id, status: "Done", steps: [step(id + "s")] }), "r");
      if (chance(0.2)) next.todos = chance(0.5) ? [{ id: "t", text: "y" }] : undefined;
      if (chance(0.2)) next.pane = chance(0.5) ? { kind: "q" } : undefined;
      if (chance(0.1)) next.activeFork = "f2";
      if (chance(0.05)) next.layout = undefined;
      if (chance(0.05)) next.id = "c2";
      if (chance(0.05)) { next.from = Math.max(0, next.from - 1); next.total = next.from + next.messages.length; }
      if (chance(0.05)) { next.from += 50; next.total = next.from + next.messages.length; }
      const apply = (held, patch, whole) => {
        const detail = { id: held.id, ...(held.activeFork !== undefined && { activeFork: held.activeFork }), ...(held.layout !== undefined && { layout: held.layout }), from: held.from, total: held.total, messages: held.messages, runs: held.runs, ...(held.todos !== undefined && { todos: held.todos }), ...(held.pane !== undefined && { pane: held.pane }) };
        const built = patchedChatPage(detail, patch);
        return built && JSON.stringify(built) === JSON.stringify(whole) || (built && sameRows(Object.entries(built).sort(), Object.entries(whole).sort()));
      };
      record({ kind: "page", light: chance(0.5), prev: JSON.parse(JSON.stringify(prev)), next: JSON.parse(JSON.stringify(next)), applyCheck: apply });
      if (chance(0.3)) record({ kind: "page", light: false, prev, next: prev, applyCheck: apply });
    }
    for (const bad of [null, [], { id: "c" }, { id: "c", from: 1, total: 5, messages: [], runs: [] }, { id: "c", from: -1, total: 0, messages: [], runs: [] }, { id: "c", from: 0.5, total: 0.5, messages: [], runs: [] }, { id: "c", from: 0, total: 1, messages: [{}], runs: [{ id: "a" }, { id: "a" }] }, { id: 5, from: 0, total: 0, messages: [], runs: [] }]) {
      record({ kind: "page", prev: bad, next: page(0, 2) });
      record({ kind: "page", prev: page(0, 2), next: bad });
    }
    write("deltas", cases);
    // The light projection alone, and the LRU of a session's pages.
    const lights = [];
    const lightCases = [null, undefined, 5, "text", [], {}, { id: "r" }, { id: "r", steps: [] }, { id: "r", agents: [{ id: "a", spec: 1 }] }, { id: "r", agents: [{ id: "a" }] }, { id: "r", steps: [{ id: "a", input: "x".repeat(401) }, { id: "b", name: "ASK_USER", input: "x".repeat(900) }, { id: "c", name: 5, output: "y".repeat(401), input: "ok" }, { id: "d", input: "z".repeat(401), output: "q".repeat(401) }, { id: "e", name: "Bash", input: JSON.stringify({ run_in_background: true }) + " ".repeat(500) }, { id: "f", name: "bash", input: JSON.stringify({ run_in_background: false }) + " ".repeat(500) }, { id: "g", name: "bash", source: "mcp", input: JSON.stringify({ detach: true }) + " ".repeat(500) }, { id: "h", name: "terminal", input: "not json " + " ".repeat(500) }, { id: "i", background: true, input: "x".repeat(401) }, { id: "😀", input: "😀".repeat(201) }, { id: "j", input: "😀".repeat(200) }], agents: [{ id: "a" }] }, { id: "r", steps: [{ id: "a", output: "o".repeat(500) }], teamwork: [{ id: "t", steps: [{ id: "x", input: "i".repeat(500) }] }, { id: "u" }, { id: "v", steps: null }] }, { runs: [{ id: "r1", steps: [{ id: "a", input: "x".repeat(500) }] }, { id: "r2" }, null], total: 1 }, { runs: "no", id: "x" }];
    const { lightPart } = await link("parts.mjs");
    for (const value of lightCases) lights.push({ value: value === undefined ? U : value, ...answer(() => plain(lightPart(value === undefined ? undefined : JSON.parse(JSON.stringify(value))) ?? null)) });
    write("deltas-light", lights);
    // A session's remembered pages: the oldest go when there are too many or too much.
    const lru = [];
    const bases = new Map();
    for (const [name, bytes, entries, limit] of [["a", 10, 3, 100], ["b", 20, 3, 100], ["c", 30, 3, 100], ["a", 10, 3, 100], ["d", 5, 3, 100], ["e", 90, 3, 100], ["f", 101, 3, 100], ["g", 50, 3, 100], ["h", 50, 3, 100], ["e", 0, 3, 100], ["i", 1, 12, 2000]]) {
      d.rememberChatPageBase(bases, name, name === "e" && bytes === 0 ? null : { bytes }, entries, limit);
      lru.push({ name, bytes, entries, limit, none: name === "e" && bytes === 0, expect: [...bases.entries()].map(([key, value]) => [key, value.bytes]) });
    }
    write("deltas-lru", lru);
  },

  async jsoncache() {
    const { interned, jsonFragments, sameFragments, jsonOf } = await link("json-cache.mjs");
    // A tree in which {"$interned": record} is the copy made of that record; the same copy is used where the same path is.
    const build = (tree, copies = new Map(), at = "") => {
      if (tree && typeof tree === "object" && !Array.isArray(tree) && Object.keys(tree).length === 1 && "$interned" in tree) {
        const held = copies.get(at);
        const copy = interned(held?.record ?? tree.$interned, (record) => ({ ...record }));
        copies.set(at, { record: held?.record ?? tree.$interned });
        return copy;
      }
      if (Array.isArray(tree)) return tree.map((item, index) => build(item, copies, at + "/" + index));
      if (tree && typeof tree === "object") return Object.fromEntries(Object.entries(tree).map(([key, item]) => [key, build(item, copies, at + "/" + key)]));
      return tree;
    };
    const trees = [
      null, 1, "text", [], {}, { a: 1 }, [1, "two", null, true, { x: [] }],
      { rows: [{ $interned: { id: "a", n: 1, t: "x\u2028\"y" } }, { $interned: { id: "b", n: 2 } }, { plain: 1 }] },
      { rows: [{ $interned: { id: "a", nested: { x: 1 } } }, { $interned: { id: "b", list: [1] } }], tail: "end" },
      [{ $interned: { a: 1 } }, { $interned: { a: 1 } }, { $interned: { a: 2 } }],
      { $interned: { whole: true } },
      { chat: { messages: [{ $interned: { role: "user", text: "héllo 😀" } }, { $interned: { role: "assistant", text: "" } }], layout: 0 }, runs: [] },
      { empty: { $interned: {} }, after: [{ $interned: {} }] },
      { a: { $interned: { k: null, f: false, s: "" } }, "ключ": [[{ $interned: { z: 0 } }]] },
    ];
    const cases = trees.map((tree) => {
      const first = jsonFragments(build(tree));
      const copies = new Map();
      const a = build(tree, copies);
      const b = build(tree, copies);
      return { tree, expect: { fragments: first, text: jsonOf(build(tree)), same: sameFragments(jsonFragments(a), jsonFragments(b)), plain: JSON.stringify(build(tree)) } };
    });
    write("jsoncache", cases);
  },
  async clip() {
    const x = await link("feedback-clip.mjs");
    const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
    const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
    const u64 = (n) => Buffer.concat([u32(Math.floor(n / 2 ** 32)), u32(n % 2 ** 32)]);
    const box = (type, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([u32(8 + body.length), Buffer.from(type, "latin1"), body]); };
    const big = (type, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([u32(1), Buffer.from(type, "latin1"), u64(16 + body.length), body]); };
    const zeros = (n) => Buffer.alloc(n);
    const build = (o = {}) => {
      const ver = o.v1 ? 1 : 0;
      const time = (n) => (ver ? u64(n) : u32(n));
      const timescale = o.timescale ?? 1000;
      const duration = o.duration ?? 2000;
      const mvhd = box("mvhd", Buffer.from([ver, 0, 0, 0]), time(o.ctime ?? 0), time(o.mtime ?? 0), u32(timescale), ver ? u64(duration) : u32(duration), u32(0x10000), u16(0x100), zeros(70));
      const tkhd = box("tkhd", Buffer.from([ver, 0, 0, 3]), time(o.tctime ?? 0), time(0), u32(1), u32(0), ver ? u64(duration) : u32(duration), zeros(60));
      const mdhd = box("mdhd", Buffer.from([ver, 0, 0, 0]), time(o.mctime ?? 0), time(0), u32(timescale), ver ? u64(duration) : u32(duration), u16(0x55c4), u16(0));
      const hdlr = box("hdlr", zeros(4), zeros(4), Buffer.from(o.handler ?? "vide", "latin1"), zeros(12), Buffer.from("Video\0"));
      const media = o.audio ? box("smhd", zeros(8)) : box("vmhd", Buffer.from([0, 0, 0, 1]), zeros(8));
      const url = box("url ", Buffer.from([0, 0, 0, o.external ? 0 : 1]));
      const dref = box("dref", zeros(4), u32(o.drefCount ?? 1), url);
      const avcC = box("avcC", Buffer.from([1, 0x64, 0, 0x1f, 0xff, 0xe1, 0, 4, 0x67, 0x64, 0, 0x1f, 1, 0, 2, 0x68, 0xee]));
      const entry = box(o.codec ?? "avc1", zeros(6), u16(1), zeros(16), u16(o.w ?? 640), u16(o.h ?? 480), zeros(50), avcC, ...(o.entryExtra ? [box("free", zeros(4))] : []));
      const stsd = box("stsd", zeros(4), u32(o.entries ?? 1), entry);
      const stts = box("stts", zeros(4), u32(1), u32(o.samples ?? 4), u32(500));
      const stsc = box("stsc", zeros(4), u32(1), u32(1), u32(2), u32(1));
      const stsz = box("stsz", zeros(4), u32(0), u32(o.samples ?? 4));
      const mdatBody = Buffer.from("0123456789abcdef0123456789abcdef", "latin1");
      const make = (mdatAt) => {
        const chunks = o.chunks ?? 2;
        const offsets = Buffer.concat(Array.from({ length: chunks }, (_, n) => (o.co64 ? u64(mdatAt + (o.bigMdat ? 16 : 8) + n * 4 + (o.badChunk ?? 0)) : u32(mdatAt + (o.bigMdat ? 16 : 8) + n * 4 + (o.badChunk ?? 0)))));
        const co = box(o.co64 ? "co64" : "stco", zeros(4), u32(chunks), offsets);
        const stbl = box("stbl", stsd, stts, stsc, stsz, co, ...(o.stblExtra ? [box(o.stblExtra, zeros(4))] : []));
        const minf = box("minf", media, box("dinf", dref), stbl);
        const mdia = box("mdia", mdhd, hdlr, minf);
        const trak = box("trak", tkhd, mdia);
        const extras = o.moovExtra ?? [];
        const moovBody = [mvhd, trak, ...(o.audioTrack ? [trak] : []), ...extras.map((e) => box(e, zeros(6)))];
        return (o.bigMoov ? big : box)("moov", ...moovBody);
      };
      const ftyp = box("ftyp", Buffer.from(o.brand ?? "isom", "latin1"), u32(0), Buffer.from("isomavc1", "latin1"));
      const before = (o.before ?? []).map((t) => box(t, zeros(o.padding ?? 12)));
      const after = (o.after ?? []).map((t) => box(t, zeros(8)));
      const head = Buffer.concat([ftyp, ...before]);
      const moovSize = make(0).length;
      const mdatAt = head.length + moovSize;
      const mdat = o.bigMdat ? big("mdat", mdatBody) : box("mdat", mdatBody);
      return Buffer.concat([head, make(mdatAt), mdat, ...after, ...(o.tail ? [Buffer.from(o.tail)] : [])]);
    };
    const bases = {
      ok: {},
      v1: { v1: true },
      co64: { co64: true },
      bigBoxes: { bigMoov: true, bigMdat: true, co64: true },
      times: { ctime: 3_700_000_000, mtime: 3_700_000_001, tctime: 5, mctime: 7 },
      timesV1: { v1: true, ctime: 3_700_000_000, mtime: 9, tctime: 5, mctime: 7 },
      udta: { moovExtra: ["udta"] },
      freeBefore: { before: ["free"], times: 1, ctime: 12 },
      metaMany: { before: ["free", "skip"], moovExtra: ["udta", "meta", "uuid"], after: ["wide"], ctime: 99 },
      metaBig: { bigMoov: true, co64: true, before: ["uuid"], moovExtra: ["udta"], ctime: 1 },
      entryFree: { entryExtra: true },
      stblFree: { stblExtra: "free" },
      audio: { audio: true },
      audioHandler: { handler: "soun" },
      textHandler: { handler: "text" },
      twoTracks: { audioTrack: true },
      hevc: { codec: "hvc1" },
      twoEntries: { entries: 2 },
      external: { external: true },
      drefCount: { drefCount: 2 },
      moof: { after: ["moof"] },
      mvex: { moovExtra: ["mvex"] },
      sidx: { before: ["sidx"] },
      oddTop: { after: ["abcd"] },
      oddMoov: { moovExtra: ["abcd"] },
      isomBrand: { brand: "qt  " },
      mp42: { brand: "mp42" },
      short: { duration: 100 },
      long: { duration: 31_000 },
      edgeShort: { duration: 500 },
      edgeLong: { duration: 30_000 },
      slow: { timescale: 0 },
      wide: { w: 1921, h: 100 },
      pixels: { w: 1920, h: 1081 },
      tall: { w: 100, h: 1921 },
      zeroDim: { w: 0, h: 480 },
      fullHd: { w: 1920, h: 1080 },
      noSamples: { samples: 0 },
      manySamples: { samples: 3601 },
      maxSamples: { samples: 3600 },
      noChunks: { chunks: 0 },
      badChunk: { badChunk: 10_000 },
      padded: { before: ["free"], padding: 100, ctime: 5 },
      trailing: { tail: "xyz" },
    };
    const files = Object.fromEntries(Object.entries(bases).map(([name, o]) => [name, build(o)]));
    let seed = 12345;
    const random = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const hash = (bytes) => createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    const run = (bytes, limits) => {
      const strip = (() => { try { const out = x.stripClip(new Uint8Array(bytes)); return { len: out.length, sha: hash(out), same: Buffer.compare(Buffer.from(out), bytes) === 0 }; } catch (error) { return { error: String(error?.message ?? error) }; } })();
      const inspect = (() => { try { const r = x.inspectClip(new Uint8Array(bytes), limits); return r; } catch (error) { return { threw: String(error?.message ?? error) }; } })();
      let after = null;
      try { after = x.inspectClip(x.stripClip(new Uint8Array(bytes)), limits); } catch { after = null; }
      return { strip, inspect, after };
    };
    const cases = [{ bases: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, bytes.toString("base64")])) }];
    const add = (base, edit = {}, limits) => {
      let bytes = Buffer.from(files[base]);
      if (edit.cut !== undefined) bytes = bytes.subarray(0, edit.cut);
      for (const [at, value] of edit.flips ?? []) if (at < bytes.length) bytes[at] = value;
      cases.push({ base, ...edit, ...(limits ? { limits } : {}), expect: run(bytes, limits) });
    };
    for (const name of Object.keys(files)) add(name);
    for (const name of ["ok", "times", "metaMany", "bigBoxes", "udta"]) {
      const length = files[name].length;
      for (let cut = 0; cut < length; cut += 23) add(name, { cut });
      add(name, { cut: length - 1 });
    }
    for (const name of ["ok", "times", "metaMany", "co64", "v1", "metaBig"]) {
      for (let n = 0; n < 16; n++) {
        const flips = Array.from({ length: 1 + Math.floor(random() * 3) }, () => [Math.floor(random() * files[name].length), Math.floor(random() * 256)]);
        add(name, { flips });
      }
    }
    // Sizes of boxes at their ends, and a chunk offset moved onto each edge.
    add("ok", { flips: [[0, 0], [1, 0], [2, 0], [3, 8]] });
    add("ok", { flips: [[3, 0]] });
    add("ok", { flips: [[3, 1], [4, 0], [5, 0], [6, 0], [7, 0]] });
    // Another set of limits.
    const small = { maxBytes: 100, minSeconds: 0.5, maxSeconds: 30, maxWidth: 1920, maxHeight: 1920, maxPixels: 1920 * 1080, maxSamples: 3600 };
    add("ok", {}, small);
    add("ok", {}, { ...small, maxBytes: 100000, maxWidth: 100 });
    add("ok", {}, { ...small, maxBytes: 100000, maxPixels: 640 * 480 });
    add("ok", {}, { ...small, maxBytes: 100000, maxPixels: 640 * 480 - 1 });
    add("ok", {}, { ...small, maxBytes: 100000, maxSamples: 4 });
    add("ok", {}, { ...small, maxBytes: 100000, maxSamples: 3 });
    add("ok", {}, { ...small, maxBytes: 100000, minSeconds: 2 });
    add("ok", {}, { ...small, maxBytes: 100000, minSeconds: 2.01 });
    add("ok", {}, { ...small, maxBytes: 100000, maxSeconds: 2 });
    add("ok", {}, { ...small, maxBytes: 100000, maxSeconds: 1.99 });
    const challenge = [
      { time: 1700000000000, submission: "s", reportSha256: "a".repeat(64), clipSha256: "b".repeat(64), clipBytes: 5, consentId: "c", consentAt: 7 },
      { time: 1, submission: "s" },
      { time: null, submission: undefined, clipBytes: 0, consentId: "", consentAt: 1.5 },
    ].map((input) => ({ input: plain(input), expect: x.feedbackV2Challenge(input) }));
    const withdraw = [[1, "s"], [1700000000000, "uuid"], ["t", ""], [null, "x"]].map(([time, submission]) => ({ time, submission, expect: x.feedbackWithdrawChallenge(time, submission) }));
    const patterns = ["", "x", "0".repeat(64), "a".repeat(64), "A".repeat(64), "a".repeat(63), "a".repeat(65), "a".repeat(64) + "\n", "123e4567-e89b-42d3-a456-426614174000", "123e4567-e89b-12d3-a456-426614174000", "123e4567-e89b-42d3-c456-426614174000", "123E4567-E89B-42D3-A456-426614174000", "123e4567-e89b-42d3-a456-426614174000\n", "123e4567-e89b-42d3-b456-42661417400"].map((text) => ({ text, uuid: x.UUID_V4.test(text), sha: x.SHA256_HEX.test(text) }));
    cases.push({ challenge, withdraw, patterns, limits: x.CLIP_LIMITS });
    write("clip", cases);
  },
  async qr() {
    const x = await link("qr.mjs");
    const hash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);
    const texts = [
      "", "a", "hello", "HELLO WORLD", "0123456789", "botkins://pair?v=1&s=test&k=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ&c=23456789ABCD&h=127.0.0.1%3A1&n=Test",
      "héllo wörld ✓ 😀", "x".repeat(17), "x".repeat(18), "x".repeat(32), "x".repeat(33), "y".repeat(53), "z".repeat(78), "https://example.com/" + "p".repeat(150), "w".repeat(400), "v".repeat(1200),
      "line one\nline two", "日本語のテキスト", "A".repeat(7) + "b".repeat(9),
    ];
    const cases = [];
    for (const text of texts) {
      for (const level of ["L", "M", "Q", "H", "X"]) {
        if (text.length > 400 && level !== "M" && level !== "L") continue;
        const a = answer(() => {
          const m = x.qrModules(text, level);
          return { size: m.size, path: hash(x.qrPath(text, { level }).d), svg: hash(x.qrSvg(text, { level })), text: hash(x.qrText(text, level)) };
        });
        cases.push({ text, level, ...a });
      }
    }
    for (const [margin, dark, light] of [[0, "#000", "#fff"], [1, "red", "blue"], [3, "#1A1420", "#FFFFFF"], [7, "a&b", "c\"d"]]) {
      const text = "styled " + margin;
      cases.push({ text, level: "M", margin, dark, light, expect: { path: x.qrPath(text, { margin, level: "M" }), svg: x.qrSvg(text, { margin, dark, light, level: "M" }) } });
    }
    // One whole code, to read a difference from.
    const small = x.qrModules("a", "L");
    cases.push({ text: "a", level: "L", rows: Array.from({ length: small.size }, (_, r) => Array.from({ length: small.size }, (_, c) => (small.dark(r, c) ? "1" : "0")).join("")) });
    write("qr", cases);
  },
  async grant() {
    const x = await link("grant.mjs");
    const { generateKeyPairSync, sign } = await import("node:crypto");
    const spki = (pair) => pair.publicKey.export({ type: "spki", format: "der" });
    const keys = Array.from({ length: 3 }, () => generateKeyPairSync("ec", { namedCurve: "prime256v1" }));
    const good = keys.map(spki);
    const flip = (buffer, at, value) => { const copy = Buffer.from(buffer); copy[at] = value; return copy; };
    const b64 = (buffer) => buffer.toString("base64url");
    const candidates = [
      ...good.map(b64),
      "not-a-key", "", "a".repeat(100), "a".repeat(200), "a".repeat(201), b64(good[0]).slice(0, 60), b64(good[0]).slice(0, 99), b64(good[0]).slice(0, 121),
      b64(good[0]) + "A", b64(good[0]) + "AA", b64(good[0]) + "\n", " " + b64(good[0]), b64(good[0]) + "=", b64(good[0]).replace(/[-_]/, "+"),
      b64(generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" })),
      b64(spki(generateKeyPairSync("ec", { namedCurve: "secp384r1" }))),
      b64(spki(generateKeyPairSync("ec", { namedCurve: "secp256k1" }))),
      b64(generateKeyPairSync("rsa", { modulusLength: 1024 }).publicKey.export({ type: "spki", format: "der" })),
      b64(flip(good[0], 40, good[0][40] ^ 1)), b64(flip(good[0], 90, good[0][90] ^ 1)), b64(flip(good[1], 26, 2)), b64(flip(good[1], 26, 3)), b64(flip(good[1], 5, 0)),
      b64(Buffer.concat([good[0], Buffer.from([0])])), b64(good[0].subarray(0, 90)),
      b64(Buffer.concat([good[0].subarray(0, 26), Buffer.alloc(65)])),
      // the last character of a 122-character key carries only 2 bits of the key: the others are ignored
      b64(good[2]).slice(0, -1) + (b64(good[2]).endsWith("A") ? "B" : "A"),
      42, null, true, [], {},
    ];
    const keyCases = candidates.map((key) => ({ key, expect: x.cleanPresenceKey(key) }));
    const messages = ["m", x.grantMessage("srv", "dev", "view", "t"), x.grantMessage("srv", "dev", "control", "t"), "é✓😀"];
    const sigCases = [];
    const tweak = (der, f) => { const out = Buffer.from(der); f(out); return out; };
    keys.forEach((pair, n) => {
      for (const message of messages) {
        const der = sign("sha256", Buffer.from(message), pair.privateKey);
        const other = sign("sha256", Buffer.from(message), keys[(n + 1) % 3].privateKey);
        const raw = sign("sha256", Buffer.from(message), { key: pair.privateKey, dsaEncoding: "ieee-p1363" });
        const sigs = [b64(der), b64(other), b64(raw), "", "AAAA", b64(der) + "A", b64(der) + "=", "a".repeat(201), b64(der.subarray(0, der.length - 1)), b64(tweak(der, (o) => { o[o.length - 1] ^= 1; })), b64(tweak(der, (o) => { o[4] ^= 1; })), b64(Buffer.concat([der, Buffer.from([0])])), b64(Buffer.from("not der")), 7, null, {}];
        for (const sig of sigs) sigCases.push({ key: b64(good[n]), message, sig, expect: x.signedByPhone(b64(good[n]), message, sig) });
        sigCases.push({ key: b64(good[(n + 1) % 3]), message, sig: b64(der), expect: x.signedByPhone(b64(good[(n + 1) % 3]), message, b64(der)) });
      }
    });
    // A signature as DER with the other S (n - s) is still the same signature to OpenSSL.
    const message = "high s";
    const der = sign("sha256", Buffer.from(message), keys[0].privateKey);
    const rLen = der[3];
    const rBytes = der.subarray(4, 4 + rLen);
    const sBytes = der.subarray(6 + rLen);
    const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
    const s = BigInt("0x" + sBytes.toString("hex"));
    const alt = (N - s).toString(16).padStart(64, "0");
    const altBytes = Buffer.from((Buffer.from(alt, "hex")[0] & 0x80 ? "00" : "") + alt, "hex");
    const high = Buffer.concat([Buffer.from([0x30, 2 + rLen + 2 + altBytes.length, 2, rLen]), rBytes, Buffer.from([2, altBytes.length]), altBytes]);
    for (const sig of [b64(der), b64(high)]) sigCases.push({ key: b64(good[0]), message, sig, expect: x.signedByPhone(b64(good[0]), message, sig) });
    const grantMessages = [["srv", "dev", "view", "t"], ["", "", "", ""], ["s\"v", "d\\v", "c\n", "é✓😀"], ["a", "b", "off", "c"]].map((args) => ({ args, expect: x.grantMessage(...args) }));
    write("grant", { keys: keyCases, signatures: sigCases, messages: grantMessages });
  },
  /** The phone tools as data (src/device_tools.json): what a bot is told of each, in the order of device.mjs. */
  async devicetools() {
    const x = await link("device.mjs");
    const tools = x.DEVICE_TOOLS.map((tool) => ({ name: tool.name, source: tool.source, level: tool.level, ...(tool.hands && { hands: true }), ...(tool.send && { send: tool.send }), ...(tool.file && { file: true }), description: tool.description, parameters: tool.parameters }));
    writeFileSync(join(here, "../src/device_tools.json"), JSON.stringify(tools));
    console.log("devicetools", tools.length);
  },
  async devicehelpers() {
    const x = await link("device.mjs");
    const alarms = await link("phone-alarms.mjs");
    const home = await link("apple-home.mjs");
    const { createHash } = await import("node:crypto");
    const cases = { sources: [], alarmTime: [], alarmId: [], isPhoneAlarm: [], homeRequest: [], homeReading: [], names: [] };
    for (const sources of [undefined, null, {}, { alarms: "interact" }, { alarms: "read", calendar: "interact", location: "interact", mail: "read", messages: "read" }, { mail: "interact", messages: "interact", health: "bogus", music: "read", photos: "off" }, { contacts: 5, reminders: "read", homekit: "interact" }, []]) cases.sources.push({ sources: sources ?? null, expect: x.cleanSources(sources) });
    for (const value of ["2026-12-04T10:00:00Z", "2026-12-04T10:00Z", "2026-12-04T10:00:30.5+05:30", "2026-12-04T10:00:30.1234Z", "2026-02-30T10:00:00Z", "2024-02-29T00:00:00Z", "2025-02-29T00:00:00Z", "2026-12-04T24:00:00Z", "2026-12-04T10:60:00Z", "2026-12-04T10:00:00+14:00", "2026-12-04T10:00:00+14:30", "2026-12-04T10:00:00-13:59", "2026-12-04T10:00:00+0530", "2026-12-04", "2026-12-04T10:00:00", " 2026-12-04T10:00:00Z", "2026-12-04T10:00:00Z\n", "0001-01-01T00:00:00Z", "9999-12-31T23:59:59.999Z", 5, null, "2026-13-04T10:00:00Z", "2026-00-10T10:00:00Z", "2026-12-00T10:00:00Z", "2026-04-31T10:00:00Z"]) cases.alarmTime.push({ value, expect: Number.isNaN(alarms.alarmTime(value)) ? "NaN" : alarms.alarmTime(value) });
    for (const [device, title, at] of [["d1", "Wake", 1790000000000], ["d1", "Wake", 1790000000001], ["d2", "Wake", 1790000000000], ["d1", "é✓😀", 5], ["", "", 0]]) cases.alarmId.push({ device, title, at, expect: alarms.alarmId(device, title, at, (text) => createHash("sha256").update(text).digest()) });
    for (const value of [null, {}, { id: "00000000-0000-8000-8000-000000000000", title: "x", at: 1 }, { id: "00000000-0000-8000-8000-000000000000", title: "  ", at: 1 }, { id: "00000000-0000-8000-8000-000000000000", title: "x".repeat(121), at: 1 }, { id: "00000000-0000-8000-8000-000000000000", title: "x".repeat(120), at: 1 }, { id: "00000000-0000-8000-8000-000000000000", title: "x", at: 0 }, { id: "00000000-0000-8000-8000-000000000000", title: "x", at: 8.64e15 }, { id: "00000000-0000-8000-8000-000000000000", title: "x", at: 8.64e15 + 2 }, { id: "00000000-0000-8000-8000-000000000000", title: "x", at: 1.5 }, { id: "ABCDEF00-0000-8000-8000-00000000000A", title: "x", at: 7 }, { id: "nope", title: "x", at: 1 }, { id: 5, title: "x", at: 1 }, "str"]) cases.isPhoneAlarm.push({ value, expect: alarms.isPhoneAlarm(value) });
    const byName = Object.fromEntries(x.DEVICE_TOOLS.map((tool) => [tool.name, tool]));
    const homeArgs = [
      ["phone_home_list", {}], ["phone_home_list", { limit: 50 }], ["phone_home_list", { limit: 51 }], ["phone_home_list", { limit: 0 }], ["phone_home_list", { offset: -1 }], ["phone_home_list", { offset: 3 }], ["phone_home_list", { homeId: "h 1" }], ["phone_home_list", { homeId: "h1", roomId: "r:1" }], ["phone_home_list", { deviceId: "any thing" }],
      ["phone_home_run_scene", { homeId: "h1", sceneId: "s1" }], ["phone_home_run_scene", { homeId: "h1" }], ["phone_home_run_scene", { homeId: "h1", sceneId: "x".repeat(129) }],
      ["phone_home_set", { homeId: "h", accessoryId: "a", serviceId: "s", characteristicId: "c", action: "power", value: true }], ["phone_home_set", { homeId: "h", accessoryId: "a", serviceId: "s", characteristicId: "c", action: "power", value: 1 }],
      ["phone_home_set", { homeId: "h", accessoryId: "a", serviceId: "s", characteristicId: "c", action: "brightness", value: 50 }], ["phone_home_set", { homeId: "h", accessoryId: "a", serviceId: "s", characteristicId: "c", action: "brightness", value: 50.5 }], ["phone_home_set", { homeId: "h", accessoryId: "a", serviceId: "s", characteristicId: "c", action: "brightness", value: 101 }],
      ["phone_home_set", { homeId: "h", accessoryId: "a", serviceId: "s", characteristicId: "c", action: "hue", value: 360 }], ["phone_home_set", { homeId: "h", accessoryId: "a", serviceId: "s", characteristicId: "c", action: "hue", value: 360.5 }], ["phone_home_set", { homeId: "h", accessoryId: "a", serviceId: "s", characteristicId: "c", action: "targetTemperature", value: -20.5 }],
      ["phone_home_set", { homeId: "h", accessoryId: "a", serviceId: "s", characteristicId: "c", action: "speed", value: -1 }], ["phone_home_set", { homeId: "h", accessoryId: "a", serviceId: "s", characteristicId: "c", action: "nope", value: 1 }], ["phone_home_set", { homeId: "h", accessoryId: "a", serviceId: "s", characteristicId: "c", action: "power", value: "yes" }],
      ["phone_home_control", { accessory: "Lamp" }], ["phone_home_control", { accessory: "Lamp", power: true }], ["phone_home_control", { accessory: "Lamp", power: true, brightness: 5 }], ["phone_home_control", { accessory: "Lamp", brightness: 5 }], ["phone_home_control", { accessory: "Lamp", brightness: 101 }], ["phone_home_control", { accessory: "  " }], ["phone_home_control", { accessory: "Lamp", room: "x".repeat(101), power: false }], ["phone_home_control", { accessory: "Lamp\u0007", power: false }], ["phone_home_control", { accessory: "L".repeat(100), home: "H", room: "R", power: false }], ["phone_home_control", { accessory: "Lamp", power: "on" }],
      ["phone_reminders", {}],
    ];
    for (const [name, args] of homeArgs) cases.homeRequest.push({ tool: name, args, expect: home.validHomeRequest(byName[name], args) });
    const live = (id, extra = {}) => ({ id, name: "Light " + id, reachable: true, roomId: "r1", services: [{ id: "s" + id, name: "Svc", type: "lightbulb", characteristics: [{ id: "c1", type: "power", readable: true, writable: true, action: "power", value: true }, { id: "c2", type: "brightness", readable: true, writable: true, action: "brightness", unit: "%", min: 0, max: 100, step: 1, value: 40 }, { id: "c3", type: "hue", readable: true, writable: false, action: "hue", value: 10.5 }, { id: "c4", type: "x", readable: true, writable: true, error: "timeout", value: 1 }, { id: "c5", type: "y", readable: true, writable: true, error: "weird" }, { id: "c6", type: "z", readable: false, writable: true, action: "nope", min: "a", max: 5 }] }], ...extra });
    const homes = (accessories, more = {}) => [{ id: "h1", name: "Home", rooms: [{ id: "r1", name: "Hall" }, { id: "r2", name: "Den" }], scenes: [{ id: "sc1", name: "Night" }], accessories, ...more }];
    const readings = [
      ["phone_home_list", {}, { homes: homes([live("a1")]) }],
      ["phone_home_status", {}, { homes: homes([live("a1")]) }],
      ["phone_home_status", { roomId: "r1" }, { homes: homes([live("a1"), live("a2", { roomId: "r2" })]) }],
      ["phone_home_status", { accessoryId: "a1" }, { homes: homes([live("a1"), live("a2")]) }],
      ["phone_home_status", { accessoryId: "zz" }, { homes: homes([live("a1")]) }],
      ["phone_home_list", { roomId: "r1" }, { homes: homes([]) }],
      ["phone_home_list", { homeId: "other" }, { homes: homes([live("a1")]) }],
      ["phone_home_status", {}, { homes: homes([live("a1", { reachable: false })]) }],
      ["phone_home_list", { limit: 1 }, { homes: homes([live("a1"), live("a2")]) }],
      ["phone_home_list", { limit: 2, offset: 2 }, { homes: homes([live("a1"), live("a2")]), nextOffset: 4 }],
      ["phone_home_list", { offset: 2 }, { homes: homes([live("a1")]), nextOffset: 2 }],
      ["phone_home_list", {}, { homes: homes([live("a1")]), nextOffset: "x" }],
      ["phone_home_list", {}, { homes: "no" }],
      ["phone_home_list", {}, { homes: [{ id: "h 1", name: "Home", rooms: [], scenes: [], accessories: [] }] }],
      ["phone_home_status", {}, { homes: homes([{ ...live("a1"), services: [{ id: "s", name: "S", type: "", characteristics: [] }] }]) }],
      ["phone_home_status", {}, { homes: homes([live("a1", { reachable: "yes" })]) }],
      ["phone_home_status", {}, { homes: homes([live("a1", { roomId: "bad room" })]) }],
      ["phone_home_status", {}, { homes: homes([{ ...live("a1"), services: [{ id: "s", name: "S", type: "t", characteristics: [{ id: "c", type: "t", readable: true, writable: true, value: { a: 1 } }] }] }]) }],
      ["phone_home_status", {}, { homes: homes([{ ...live("a1"), services: [{ id: "s", name: "S", type: "t", characteristics: [{ id: "c", type: "t", readable: true, writable: true, value: "text" }, { id: "d", type: "t", readable: true, writable: "yes" }] }] }]) }],
      ["phone_home_status", {}, { homes: homes([{ ...live("a1"), extra: "dropped", services: [{ id: "s", name: "S", type: "t", leak: 1, characteristics: [{ id: "c", type: "t", readable: true, writable: false, native: "dropped" }] }] }], { secret: 1 }) }],
    ];
    for (const [tool, args, input] of readings) cases.homeReading.push({ ask: { tool, deviceId: "dev1", args }, input, ...answer(() => plain(home.homeReading({ tool, deviceId: "dev1", args }, input))) });
    write("devicehelpers", cases);
  },
  async gadget() {
    const g = await link("gadget.mjs");
    const cite = await link("voice-citations.mjs");
    const voice = await link("voice.mjs");
    const b64 = (buffer) => buffer.toString("base64");
    const cases = { speakable: [], citations: [], split: [], wav: [], resample: [], wrap: [], introduction: [], settings: [], wifi: [], hello: [], part: [] };
    const markdown = [
      "", "Plain words.", "# Title\n\nSome *emphasis*, **strong** and `code`.\n\n- one\n- two\n1. three\n2) four", "```js\nconst a = 1;\n```\nafter", "~~~\nunclosed fence", "text\n\n    indented code\n    more\n\nafter",
      "<!-- hidden --> visible <b>bold</b> <br/> end", "See [the docs](https://example.com/a/b) now.", "Image ![a cat](http://x.y/cat.png) and ![](http://x.y/b.png).", "[ref link][1] and [x][]\n\n[1]: https://example.com/ref",
      "Visit https://www.example.com/path?q=1, or <https://foo.bar/baz> and www.test.org/page. Also ftp://files.example.net/x.", "Footnote[^1] here\n\n[^1]: note", "| a | b |\n|---|---|\n| 1 | 2 |\n| | 3 |", "---\n***\n___\ntext", "> quote\n>> deeper\nplain", "- [ ] todo\n- [x] done\n  - nested",
      "**bold** __also__ *it* _it_ ~~gone~~ snake_case_word 2*3*4", "Heading with hashes ###\n## Sub ##", "Answer ([JustWatch](https://j.com/a)) and ([A](https://a.com), [B](https://b.com)).", "Line one\r\nLine two\rLine three", "a    b \t c\n\n\n d .", "Code block.\n```\nx\n```\n```\ny\n```\n",
      "x".repeat(20005), "é✓😀 mixed — dash… ellipsis", "Ends with colon:\n- item", "1. First\n\n2. Second", "  - indented bullet\n\t- tab bullet", "[link](http://a.com/(paren)) end", "snake*case*word and * lone star", "Price: $5 | $6 | done", "# \n\n##\ntext",
      "Sentence one. Sentence two! Sentence three? Sentence four… [1] cite [2, 3] and [1-3].", "Trailing citation. [Src](https://s.com)\nNext line. [A](https://a.com) [B](https://b.com)\nDone. [Open the doc](https://d.com) to review.",
    ];
    for (const text of markdown) cases.speakable.push({ text, expect: g.speakable(text) });
    for (const text of [...markdown.filter((text) => text.length < 5000), "([a](b)) in ```\n([x](y))\n``` code", "(via [JustWatch](https://j.com)) and (see https://x.com/a; https://y.com) and (sources: [A](u), [B](v) & [C](w))", "[[1]](https://a.com) [[Src]](https://b.com) [[1](https://c.com)] [1](https://d.com) [1, 2](https://e.com) [1–3][r]", "Word [1] and [1,2] and [1 - 3] but not\n[1] at line start, nor [1](u) alone.", "so [a](b) yet [c](d) ."]) cases.citations.push({ text, expect: cite.stripCitationLinks(text) });
    for (const text of ["", "   ", "One short.", "Hello there. How are you doing today? I am fine! Thank you very much for asking about it.", "A".repeat(300), ("word ".repeat(60)).trim(), "This is a long sentence, with commas, and more commas; and semicolons: and colons – and dashes — to cut at, which goes on and on and on and on and on and on and on and on and on and on and on.", "First. ".repeat(40), "No end punctuation but quite long ".repeat(12), "“Quoted.” ‘Single.’ (Paren.) Next one here is a bit longer than the others so it must flow along.", "x".repeat(1000), "é".repeat(500) + ". " + "ü".repeat(300), "Ok… really!!! Yes?! Done.", null, undefined]) {
      cases.split.push({ text: text ?? null, ...(text === undefined ? { undef: true } : {}), expect: g.splitForSpeech(text) });
      if (typeof text === "string" && text.length > 100) cases.split.push({ text, later: 100, expect: g.splitForSpeech(text, 100) });
    }
    const wav = ({ tag = 1, channels = 1, rate = 16000, bits = 16, data, extensible = false, declared, extra = [] }) => {
      const fmt = Buffer.alloc(extensible ? 40 : 16);
      fmt.writeUInt16LE(extensible ? 0xfffe : tag, 0); fmt.writeUInt16LE(channels, 2); fmt.writeUInt32LE(rate, 4); fmt.writeUInt32LE(rate * channels * bits / 8, 8); fmt.writeUInt16LE(channels * bits / 8, 12); fmt.writeUInt16LE(bits, 14);
      if (extensible) { fmt.writeUInt16LE(22, 16); fmt.writeUInt16LE(bits, 18); fmt.writeUInt32LE(3, 20); fmt.writeUInt16LE(tag, 24); }
      const chunk = (id, body, size = body.length) => { const head = Buffer.alloc(8); head.write(id, 0, "latin1"); head.writeUInt32LE(size, 4); return Buffer.concat([head, body, body.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]); };
      const body = Buffer.concat([Buffer.from("WAVE"), chunk("fmt ", fmt), ...extra.map(([id, b]) => chunk(id, b)), chunk("data", data, declared)]);
      const head = Buffer.alloc(8); head.write("RIFF", 0, "latin1"); head.writeUInt32LE(body.length, 4);
      return Buffer.concat([head, body]);
    };
    const ints = (values, bytes, signed = true) => Buffer.concat(values.map((value) => { const out = Buffer.alloc(bytes); if (bytes === 1) out.writeUInt8(value); else if (bytes === 2) out.writeInt16LE(value); else if (bytes === 3) out.writeIntLE(value, 0, 3); else out.writeInt32LE(value); return out; }));
    const floats = (values) => Buffer.concat(values.map((value) => { const out = Buffer.alloc(4); out.writeFloatLE(value); return out; }));
    const wavs = {
      mono16: wav({ data: ints([0, 1000, -1000, 32767, -32768], 2) }), mono16odd: wav({ data: Buffer.concat([ints([5, -5], 2), Buffer.from([9])]) }),
      stereo16: wav({ channels: 2, data: ints([100, 200, -100, -300, 32767, 32767, -32768, 32767], 2) }), bits8: wav({ bits: 8, data: ints([0, 128, 255, 64], 1) }), bits24: wav({ bits: 24, data: ints([0, 8388607, -8388608, 256], 3) }),
      bits32: wav({ bits: 32, data: ints([0, 2147483647, -2147483648, 65536], 4) }), float: wav({ tag: 3, bits: 32, data: floats([0, 0.5, -0.5, 1, -1, 2, -2, NaN]) }), extensible: wav({ extensible: true, bits: 16, data: ints([7, 8, 9], 2) }),
      extensibleFloat: wav({ extensible: true, tag: 3, bits: 32, data: floats([0.25, -0.25]) }), streaming0: wav({ data: ints([1, 2, 3], 2), declared: 0 }), streamingMax: wav({ data: ints([1, 2, 3], 2), declared: 0xffffffff }), extraChunk: wav({ data: ints([4, 5], 2), extra: [["LIST", Buffer.from("abc")]] }),
      rate8000: wav({ rate: 8000, data: ints([1, 2], 2) }), rate3999: wav({ rate: 3999, data: ints([1, 2], 2) }), rate192001: wav({ rate: 192001, data: ints([1, 2], 2) }), channels9: wav({ channels: 9, data: ints([1, 2, 3, 4, 5, 6, 7, 8, 9], 2) }), channels0: wav({ channels: 0, data: ints([1], 2) }),
      tag2: wav({ tag: 2, data: ints([1, 2], 2) }), float16: wav({ tag: 3, bits: 16, data: ints([1, 2], 2) }), bits12: wav({ bits: 12, data: ints([1, 2], 2) }), empty: wav({ data: Buffer.alloc(0) }), threeChannel: wav({ channels: 3, data: ints([1, 2, 4, 10, 20, 30], 2) }),
    };
    const damaged = { short: Buffer.from("RIFF"), notRiff: Buffer.concat([Buffer.from("RIFX"), wavs.mono16.subarray(4)]), notWave: Buffer.concat([wavs.mono16.subarray(0, 8), Buffer.from("WAVX"), wavs.mono16.subarray(12)]), noData: wavs.mono16.subarray(0, 36), noFmt: Buffer.concat([wavs.mono16.subarray(0, 12), wavs.mono16.subarray(36)]), cutData: wavs.mono16.subarray(0, wavs.mono16.length - 3) };
    for (const [name, buffer] of Object.entries({ ...wavs, ...damaged })) {
      const result = answer(() => { const { pcm, rate } = g.pcmFromWav(buffer); return { pcm: b64(pcm), rate }; });
      cases.wav.push({ name, wav: b64(buffer), ...result });
    }
    cases.wav.push({ name: "not a buffer", wav: null, notBuffer: true, ...answer(() => g.pcmFromWav("RIFF")) });
    const tone = (count, seed = 1) => { const out = Buffer.alloc(count * 2); let x = seed; for (let i = 0; i < count; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; out.writeInt16LE(((x >> 8) & 0xffff) - 32768, i * 2); } return out; };
    for (const [from, to, count] of [[16000, 16000, 10], [16000, 8000, 33], [24000, 16000, 100], [48000, 16000, 99], [8000, 16000, 20], [16000, 24000, 7], [22050, 16000, 64], [44100, 48000, 31], [16000, 44100, 5], [48000, 8000, 480], [8000, 48000, 1], [16000, 8000, 0], [32000, 22050, 77]]) {
      const pcm = tone(count, count + from);
      cases.resample.push({ pcm: b64(pcm), from, to, expect: b64(g.resample(pcm, from, to)) });
    }
    for (const [count, rate] of [[0, 24000], [3, 16000], [10, undefined], [100, 8000]]) {
      const pcm = tone(count, 3);
      cases.wrap.push({ pcm: b64(pcm), ...(rate && { rate }), expect: b64(rate ? voice.wavFromPcm(pcm, rate) : voice.wavFromPcm(pcm)) });
    }
    const key = Buffer.alloc(32, 7).toString("base64url");
    for (const input of [{ publicKey: key }, { publicKey: key, name: "Desk", board: "esp32-s3 (v2)!", botId: "b1" }, { publicKey: Buffer.alloc(32).toString("base64url") }, { publicKey: Buffer.alloc(31, 1).toString("base64url") }, { publicKey: key, botId: "x".repeat(201), board: "a".repeat(60) + "<>" }, { publicKey: key, name: 5, botId: 7 }, {}, null, { publicKey: 5 }, { publicKey: key + "=" }, { publicKey: "!!!" }, { publicKey: key, board: " a:b +c(d)/e-f_g.h " }]) {
      cases.introduction.push({ input, ...answer(() => { const out = g.cleanIntroduction(input); return { ...out, publicKey: out.publicKey.toString("base64url") }; }) });
    }
    for (const patch of [{}, { volume: 0 }, { volume: 100 }, { volume: 101 }, { volume: -1 }, { volume: 5.5 }, { volume: "5" }, { mic: "low" }, { mic: "loud" }, { mute: true }, { mute: 1 }, { brightness: 5 }, { brightness: 4 }, { brightness: 100 }, { dimAfter: 0 }, { dimAfter: 3600 }, { dimAfter: 3601 }, { offAfter: 86400 }, { offAfter: 86401 }, { volume: 10, mic: "high", mute: false, brightness: 50, dimAfter: 20, offAfter: 200, extra: 1 }, { volume: 10, mic: "bad" }, null, [], "x", 5, { volume: null }]) cases.settings.push({ patch, ...answer(() => g.cleanSettings(patch)) });
    for (const change of [{ add: { ssid: "Home", password: "12345678" } }, { add: { ssid: "Home" } }, { add: { ssid: "Open", password: "" } }, { add: { ssid: "Home", password: "short" } }, { add: { ssid: "Home", password: "x".repeat(64) } }, { add: { ssid: "x".repeat(63) + "é" , password: "" } }, { add: { ssid: "é".repeat(16), password: "" } }, { add: { ssid: "é".repeat(17), password: "" } }, { add: { ssid: "", password: "" } }, { add: { ssid: "a\nb" } }, { add: { ssid: 5 } }, { add: { ssid: "Home", password: 5 } }, { forget: "Home" }, { forget: "" }, { forget: "a\u007f" }, { forget: "😀".repeat(8) }, { forget: "😀".repeat(9) }, {}, null, { add: 5, forget: "Z" }, { add: null, forget: "Z" }, { add: "x" }]) cases.wifi.push({ change, ...answer(() => g.cleanWifiChange(change)) });
    for (const input of [{}, null, { board: "esp32", firmware: "1.2.3", rate: 16000, screen: { width: 240, height: 240, round: true }, mic: false, speaker: false, wifi: { network: "Home", saved: ["Home", "Home", "Away", "", 5], signal: -60 } }, { rate: 12345, screen: { width: 0, height: 5 } }, { rate: "24000", screen: { width: 4096, height: 4097 } }, { screen: { width: 10, height: 10, round: 1 } }, { mic: true, speaker: true }, { wifi: { saved: "no", signal: 5 } }, { wifi: { network: "x".repeat(33), saved: Array.from({ length: 12 }, (_, i) => "n" + i), signal: -127 } }, { wifi: { signal: -128 } }, { wifi: 5 }, { board: "<<>>", firmware: "v1 (beta)+x" }, { board: "a".repeat(80) }]) cases.hello.push({ input, ...answer(() => g.cleanHello(input)) });
    const bots = [{ id: "b1", name: "Gordie", look: { hue: 3 } }, { id: "b2", name: "Hidden", hidden: true }, { id: "b3", name: "Third\nname" }];
    const device = (gadget) => ({ id: "g1", name: "Desk", kind: "gadget", ...(gadget && { gadget }) });
    const chat = (messages, more = {}) => ({ id: "c1", title: "Chat\ttitle", botId: "b1", messages, ...more });
    const reply = [{ role: "user", text: "hi" }, { role: "assistant", text: "**Hello** there. How are you?" }];
    const parts = [
      { device: device(), bots, chat: undefined }, { device: device({ botId: "b3", settings: { volume: 20 } }), bots, chat: undefined }, { device: device(), bots: [], chat: undefined }, { device: device(), bots: [bots[1]], chat: undefined },
      { device: device(), bots, chat: chat(reply) }, { device: device(), bots, chat: chat([...reply, { role: "user", text: "next" }]) }, { device: device(), bots, chat: chat([{ role: "assistant", text: "[SILENT]" }, { role: "assistant", text: "Real", interim: true }, { role: "assistant", text: "Partial", voicePartial: true }, { role: "assistant", text: "  " }, { role: "assistant", text: "Spoken one." }]) },
      { device: device(), bots, chat: chat(reply), live: { active: ["c1"] } }, { device: device(), bots, chat: chat(reply), live: { streams: { c1: "typing" } }, steps: 4 }, { device: device(), bots, chat: chat(reply), live: { active: ["c1"], intents: { c1: "Checking\nthe files " + "x".repeat(80) }, queued: { c1: [1, 2] } }, steps: 2 },
      { device: device(), bots, chat: chat(reply), live: { requests: [{ id: "r1", kind: "permission", title: "Allow?", preview: "p".repeat(300), choices: ["a", "b", "c", "d", "e", "f", "g", "h"], remember: true, freeform: true, chatId: "c1" }] } },
      { device: device(), bots, chat: chat(reply), live: { requests: [{ id: "r2", kind: "secure", title: "secret", chatId: "c1" }] } }, { device: device(), bots, chat: chat(reply), live: { requests: [{ id: "r3", kind: "question", title: "Which?", group: true, chatId: "c1" }] } }, { device: device(), bots, chat: chat(reply), live: { requests: [{ id: "r4", kind: "question", title: "Which?", questions: [1, 2], chatId: "c1" }] } },
      { device: device(), bots, chat: chat(reply), live: { requests: [{ id: "r5", dispatch: true, chatId: "c1" }, { id: "r6", review: true, chatId: "c1" }, { id: "r7", chatId: "other" }, { id: "r8", chatId: "c1", expiresAt: 100, kind: "x", title: "old" }, { id: "r9", chatId: "c1", expiresAt: 5000, kind: "x", title: "new" }] }, now: 1000 },
      { device: device(), bots, chat: chat(reply), voice: { hear: true, speak: true, live: "openai" } }, { device: device(), bots, chat: chat(reply), voice: { hear: 1 }, face: { look: "l1" }, restart: "abc" }, { device: device({ settings: { mute: true, brightness: 10 } }), bots, chat: chat(reply), wifi: [{ id: "w1", add: { ssid: "Home", password: "pw" }, at: 1 }, { id: "w2", forget: "Old", at: 2 }] },
      { device: device(), bots, chat: chat([{ role: "assistant", text: "x".repeat(3000) }]) }, { device: device({ botId: "b2" }), bots, chat: chat(reply, { botId: "b2" }) },
    ];
    for (const input of parts) cases.part.push({ input: plain(input) ?? {}, ...(input.chat === undefined && { noChat: true }), ...answer(() => plain(g.gadgetPart(input))) });
    write("gadget", cases);
  },
  async http() {
    const h = await link("http.mjs");
    const cases = { frames: [], follow: [], hello: [] };
    for (const [kind, bytes] of [[7, []], [2, [0, 200, 1, 2, 3]], [255, Array.from({ length: 300 }, (_, i) => i % 256)], [0, [9]]]) cases.frames.push({ kind, bytes, expect: [...h.streamFrame(kind, Buffer.from(bytes))] });
    const realNow = Date.now;
    // Scripts of what the socket looked like at each moment: the stream asks ready() and pressure(), or sends.
    const scripts = [
      [{ op: "pressure", at: 1000, length: 0 }, { op: "pressure", at: 1000, length: 20000 }, { op: "pressure", at: 1000, length: 70000 }, { op: "pressure", at: 1000, length: 300000 }, { op: "pressure", at: 1000, length: 0, drain: true }],
      [{ op: "ready", at: 1000, length: 0 }, { op: "ready", at: 2000, length: 100, drain: true }, { op: "pressure", at: 2500, length: 100, drain: true }, { op: "pressure", at: 3500, length: 100, drain: true }, { op: "ready", at: 20000, length: 100, drain: true }, { op: "ready", at: 32000, length: 100, drain: true }, { op: "ready", at: 33000, length: 0 }],
      [{ op: "ready", at: 1000, length: 5 * 1024 * 1024, drain: true }, { op: "ready", at: 1001, length: 0, destroyed: true }, { op: "pressure", at: 1002, length: 0, destroyed: true }],
      [{ op: "send", at: 1000, length: 10, ok: true }, { op: "send", at: 2000, length: 10, ok: false }, { op: "pressure", at: 3000, length: 0 }, { op: "pressure", at: 4000, length: 0 }, { op: "pressure", at: 5500, length: 0 }, { op: "pressure", at: 5600, length: 0 }, { op: "send", at: 6000, length: 5 * 1024 * 1024 + 1, ok: true }],
      [{ op: "ready", at: 1000, length: 100, drain: true }, { op: "pressure", at: 1500, length: 100, drain: true }, { op: "pressure", at: 2000, length: 100, drain: true }, { op: "pressure", at: 2600, length: 100, drain: true }, { op: "pressure", at: 3500, length: 100, drain: true }, { op: "send", at: 3600, length: 100, ok: true, drain: true }],
    ];
    for (const script of scripts) {
      let now = 0;
      Date.now = () => now;
      const res = { destroyed: false, writableNeedDrain: false, writableLength: 0, headersSent: false, socket: null, on() {}, writeHead() {}, flushHeaders() {}, write() { return res.nextWrite; }, destroy() { res.destroyed = true; } };
      const stream = new h.LinkHttp().streamPush(res);
      const steps = [];
      for (const step of script) {
        now = step.at;
        res.writableNeedDrain = !!step.drain; res.writableLength = step.length; res.destroyed = !!step.destroyed; res.nextWrite = step.ok;
        const out = step.op === "ready" ? { ready: stream.ready() } : step.op === "pressure" ? { pressure: stream.pressure() } : (stream.send(Buffer.from("x")), {});
        steps.push({ ...step, ...out, destroyedAfter: res.destroyed });
      }
      cases.follow.push({ steps });
    }
    Date.now = realNow;
    write("http", cases);
  },
};

for (const [name, run] of Object.entries(generators)) {
  if (only.size && !only.has(name)) continue;
  await run();
}
