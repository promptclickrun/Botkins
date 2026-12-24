// What the JavaScript `HomeWidgets` (home-widgets.mjs) does on a made-up workspace: every refusal of the
// render_widget tool, the rows it keeps, and the life of a saved widget (save, refresh, publish, pause, remove).
// The routines are a stand-in: only what a widget puts in them (name, prompt, enabled) is compared.
import { pathToFileURL } from "node:url";
import path from "node:path";
import { DESKTOP, hash, sections, write } from "./lib.mjs";

const NOW = 1_768_480_245_123;
const HOUR = 3_600_000;

sections.home = async () => {
  process.env.TZ = "UTC";
  const realNow = Date.now;
  Date.now = () => NOW;
  const { HomeWidgets } = await import(pathToFileURL(path.join(DESKTOP, "home-widgets.mjs")).href);
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const norm = (v) => typeof v === "string" && uuid.test(v) ? "UUID" : Array.isArray(v) ? v.map(norm) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, norm(x)])) : v;

  const widgetOf = (extra = {}) => ({
    id: "w1", chatId: "c1", title: "Steps", size: "small", style: "ink", showNotes: true, showJoin: false, everyMinutes: 0, revision: 0,
    kind: "metric", items: [{ label: "Steps", value: 10 }], unit: "steps", updatedAt: 1000, source: "Health", readTool: "x__steps", refresh: "Read the steps", ...extra,
  });
  const cardOf = (widget) => ({ id: widget.id, replies: [], widget, title: widget.title, blocks: [{ type: "list", items: ["Steps · 10 · steps"] }] });
  const base = () => ({
    chats: [
      { id: "c1", botId: "b1", title: "Main", messages: [] },
      { id: "cg", botId: "b1", title: "Group", group: true, messages: [] },
      { id: "cm", botId: "b1", title: "Member", createdBy: "member-1", messages: [] },
      { id: "r1", botId: "b1", title: "Routine · Widget: Steps", messages: [], schedules: [{ id: 1, routine: true, enabled: false, widgetId: "w1", name: "Widget: Steps", prompt: "old" }] },
      { id: "r2", botId: "b1", title: "Routine · other", messages: [], schedules: [{ id: 1, routine: true, enabled: true, name: "other", prompt: "other" }] },
    ],
    runs: [
      { id: "run1", chatId: "c1", status: "running", time: 1 },
      { id: "rung", chatId: "cg", status: "running", time: 1 },
      { id: "runm", chatId: "cm", status: "running", time: 1 },
      { id: "runr", chatId: "r1", status: "running", time: 1, widgetId: "w1", widgetRevision: 1, scheduleId: 1 },
      { id: "runs", chatId: "r2", status: "running", time: 1, scheduleId: 1 },
      { id: "runp", chatId: "c1", status: "running", time: 1, panelId: "p1" },
    ],
  });
  const withWidget = (widget, run = "run1") => {
    const setup = base();
    setup.runs.find((r) => r.id === run).cards = [cardOf(widget)];
    return setup;
  };

  const world = (setup) => {
    const state = structuredClone(setup);
    const sent = [];
    const tasks = new Map();
    const ws = {
      state, closing: false, active: new Map(), events: { on() {} },
      scrubOutput: (s) => s.replaceAll("sk-live-secret", "[redacted]"),
      save() {}, send: (chatId, text, opts) => { sent.push({ chatId, text, opts }); return { id: "turn" }; },
      chat: (id) => { const chat = state.chats.find((c) => c.id === id); if (!chat) throw new Error("Unknown chat"); return chat; },
      panels: { routines: {
        list: (botId) => state.chats.flatMap((chat) => (chat.schedules ?? []).filter((entry) => entry.routine && (!botId || chat.botId === botId)).map((entry) => ({ chat, entry }))),
        fields: (data) => ({ name: data.name, prompt: data.prompt, cadence: data.cadence }),
        buildChat: (data) => ({ id: "built", botId: data.botId, title: "Routine · " + data.name, messages: [], schedules: [{ id: 1, routine: true, enabled: true, name: data.name, prompt: data.prompt, cadence: data.cadence }] }),
      } },
    };
    ws.panels.widgets = new HomeWidgets(ws);
    const task = (runId) => {
      if (!tasks.has(runId)) tasks.set(runId, { stopped: false });
      const run = state.runs.find((r) => r.id === runId);
      ws.active.set(run.chatId, tasks.get(runId));
      return tasks.get(runId);
    };
    return { ws, state, sent, task };
  };

  const snapshot = (w) => ({
    cards: w.state.runs.flatMap((run) => (run.cards ?? []).map((card) => {
      const { drawing, layout, data, ...widget } = card.widget ?? {};
      return { run: run.id, ...card, widget: { ...widget, ...(drawing && { drawing: hash(drawing) }), ...(layout && { layout: hash(layout) }), ...(data && { data }) } };
    })),
    routines: w.state.chats.filter((c) => c.schedules).map((c) => ({ chat: c.id === "built" ? "built" : c.id, title: c.title, entries: c.schedules.map(({ id, enabled, widgetId, name, prompt, widgetMinutes }) => ({ id, enabled, widgetId, name, prompt, widgetMinutes })) })),
    sent: w.sent,
  });

  const stub = (name, description, props, required, handler) => ({ name, props, required, handler });
  const describe = async (call) => {
    try {
      const out = await call();
      if (out && out.content) return { proof: { text: JSON.parse(out.content[0].text), images: out.content.length - 1, kinds: [...new Set(out.content.slice(1).map((p) => p.type))] } };
      return { ok: typeof out === "string" ? JSON.parse(out) : out ?? null };
    } catch (error) {
      if (error.content) return { proofError: error.message, images: error.content.length - 1 };
      return { err: error.message };
    }
  };

  let lastReview;
  const play = async (setup, steps) => {
    const w = world(setup);
    lastReview = undefined;
    const out = [];
    for (const step of steps) {
      const home = w.ws.panels.widgets;
      const chatOf = (runId) => w.state.chats.find((c) => c.id === w.state.runs.find((r) => r.id === runId).chatId);
      let result;
      if (step.op === "design" || step.op === "publish") {
        const run = w.state.runs.find((r) => r.id === step.run);
        const task = w.task(step.run);
        if (step.read !== undefined) task.widgetRead = step.read;
        const tools = home.tool(stub, chatOf(step.run), run, { people: step.people ?? ["owner"] }, step.child ? { ...task, childId: "x" } : task);
        const args = JSON.parse(JSON.stringify(step.args ?? {}).replace('"$review"', JSON.stringify(lastReview ?? "none")));
        result = tools.length ? await describe(() => tools[0].handler(args)) : { none: true };
        const id = result.proof?.text?.reviewId;
        if (id) { lastReview = id; result.proof.text.reviewId = "REVIEW"; }
      } else if (step.op === "save") {
        result = await describe(() => home.save(step.chat, step.id, step.request, step.person ?? "owner"));
      } else if (step.op === "views") {
        result = await describe(() => home.views());
      } else if (step.op === "binding") {
        result = await describe(() => { home.binding(chatOf(step.run), w.state.runs.find((r) => r.id === step.run)); return true; });
      } else if (step.op === "dispatch") {
        const chat = w.state.chats.find((c) => c.id === step.chat);
        result = await describe(() => home.dispatch(chat, chat.schedules[0], step.trigger ?? "scheduled"));
      } else if (step.op === "switched") {
        const chat = w.state.chats.find((c) => c.id === step.chat);
        result = await describe(() => home.switched(chat.schedules[0], step.enabled));
        if (!result.err) chat.schedules[0].enabled = step.enabled;
      } else if (step.op === "removeChats") {
        result = await describe(() => home.removeChats(new Set(step.ids)));
      }
      const after = norm(snapshot(w));
      if (process.env.HOME_DEBUG === current) console.log(JSON.stringify({ step, result: norm(result), after }, null, 1));
      out.push({ op: step.op, result: norm(result), after });
    }
    return out;
  };

  const records = [];
  const setups = [];
  let current = "";
  const add = async (name, setup, steps) => {
    current = name;
    const key = JSON.stringify(setup);
    let at = setups.findIndex((known) => JSON.stringify(known) === key);
    if (at < 0) at = setups.push(setup) - 1;
    records.push({ name, setup: at, steps, out: await play(setup, steps) });
  };
  const design = (args, extra = {}) => ({ op: "design", run: "run1", args, ...extra });
  const D = base();

  // Shortcut widgets, kind by kind: the rows that are kept and the ones that are refused.
  const event = (extra = {}) => ({ label: "Standup", at: 1_768_480_000_000, until: 1_768_483_600_000, ...extra });
  const shortcuts = [
    ["list", { kind: "list", title: "Chores", items: [{ label: "Dishes", detail: "after dinner", value: 2 }, { label: "Bins" }] }],
    ["list-bad-value", { kind: "list", title: "Chores", items: [{ label: "Dishes", value: "two" }] }],
    ["list-huge-value", { kind: "list", title: "Chores", items: [{ label: "Dishes", value: 1e300 }] }],
    ["list-default-style", { kind: "list", title: "Plain", items: [] }],
    ["list-style", { kind: "list", title: "Plain", style: "lilac", size: "large", items: [{ label: "A" }] }],
    ["list-bad-size", { kind: "list", title: "Plain", size: "huge", items: [{ label: "A" }] }],
    ["list-extra-large", { kind: "list", title: "Plain", size: "extraLarge", items: [{ label: "A" }] }],
    ["list-tall", { kind: "list", title: "Plain", size: "tall", items: [{ label: "A" }] }],
    ["list-too-many", { kind: "list", title: "Plain", items: Array.from({ length: 41 }, (_, i) => ({ label: "Row " + i })) }],
    ["list-not-array", { kind: "list", title: "Plain", items: "no" }],
    ["list-null-row", { kind: "list", title: "Plain", items: [null] }],
    ["list-long-label", { kind: "list", title: "Plain", items: [{ label: "x".repeat(121) }] }],
    ["list-long-detail", { kind: "list", title: "Plain", items: [{ label: "x", detail: "y".repeat(221) }] }],
    ["list-secret", { kind: "list", title: "Plain", items: [{ label: "key sk-live-secret" }] }],
    ["list-hidden", { kind: "list", title: "Plain", items: [{ label: "a\u200bb" }] }],
    ["list-tab", { kind: "list", title: "Plain", items: [{ label: "a\tb" }] }],
    ["list-spaces", { kind: "list", title: "Plain", items: [{ label: "  a   b  " }] }],
    ["list-blank", { kind: "list", title: "Plain", items: [{ label: "   " }] }],
    ["list-not-string", { kind: "list", title: "Plain", items: [{ label: 5 }] }],
    ["list-bytes", { kind: "list", title: "Plain", items: Array.from({ length: 40 }, (_, i) => ({ label: "L".repeat(100) + i, detail: "D".repeat(200) })) }],
    ["list-title-long", { kind: "list", title: "T".repeat(61), items: [] }],
    ["list-title-missing", { kind: "list", items: [] }],
    ["list-title-newline", { kind: "list", title: "a\nb", items: [] }],
    ["no-kind", { title: "Plain", items: [] }],
    ["bad-kind", { kind: "chart", title: "Plain", items: [] }],
    ["kind-and-data", { kind: "list", title: "Plain", items: [], data: {} }],
    ["score", { kind: "score", title: "Game", items: [{ label: "Home", value: 3 }, { label: "Away" }] }],
    ["score-one-side", { kind: "score", title: "Game", items: [{ label: "Home", value: 3 }] }],
    ["score-fraction", { kind: "score", title: "Game", items: [{ label: "Home", value: 1.5 }, { label: "Away" }] }],
    ["score-big", { kind: "score", title: "Game", items: [{ label: "Home", value: 10000 }, { label: "Away" }] }],
    ["score-negative", { kind: "score", title: "Game", items: [{ label: "Home", value: -1 }, { label: "Away" }] }],
    ["metric", { kind: "metric", title: "Steps", unit: "steps", items: [{ label: "Today", value: 7421.5 }, { label: "Yesterday", value: 3 }] }],
    ["metric-empty", { kind: "metric", title: "Steps", items: [] }],
    ["metric-no-value", { kind: "metric", title: "Steps", items: [{ label: "Today" }] }],
    ["metric-unit-long", { kind: "metric", title: "Steps", unit: "x".repeat(13), items: [{ label: "Today", value: 1 }] }],
    ["metric-unit-null", { kind: "metric", title: "Steps", unit: null, items: [{ label: "Today", value: 1 }] }],
    ["progress", { kind: "progress", title: "Book", goal: 300, shape: "bar", unit: "pages", items: [{ label: "Read", value: 120 }] }],
    ["progress-default-shape", { kind: "progress", title: "Book", goal: 300, items: [{ label: "Read", value: 120 }] }],
    ["progress-bad-shape", { kind: "progress", title: "Book", goal: 300, shape: "pie", items: [{ label: "Read", value: 120 }] }],
    ["progress-null-shape", { kind: "progress", title: "Book", goal: 300, shape: null, items: [{ label: "Read", value: 120 }] }],
    ["progress-no-goal", { kind: "progress", title: "Book", items: [{ label: "Read", value: 120 }] }],
    ["progress-zero-goal", { kind: "progress", title: "Book", goal: 0, items: [{ label: "Read", value: 1 }] }],
    ["progress-negative", { kind: "progress", title: "Book", goal: 3, items: [{ label: "Read", value: -1 }] }],
    ["progress-empty", { kind: "progress", title: "Book", goal: 3, items: [] }],
    ["forecast", { kind: "forecast", title: "Weather", unit: "°C", items: [{ label: "Mon", low: 3, high: 9, condition: "rain", value: 5 }, { label: "Tue", low: 1, high: 4, condition: "sun", detail: "ignored" }] }],
    ["forecast-no-unit", { kind: "forecast", title: "Weather", items: [{ label: "Mon", low: 3, high: 9, condition: "rain" }] }],
    ["forecast-bad-unit", { kind: "forecast", title: "Weather", unit: "K", items: [{ label: "Mon", low: 3, high: 9, condition: "rain" }] }],
    ["forecast-value-later", { kind: "forecast", title: "Weather", unit: "°F", items: [{ label: "Mon", low: 3, high: 9, condition: "rain" }, { label: "Tue", low: 3, high: 9, condition: "rain", value: 5 }] }],
    ["forecast-low-high", { kind: "forecast", title: "Weather", unit: "°F", items: [{ label: "Mon", low: 9, high: 3, condition: "rain" }] }],
    ["forecast-condition", { kind: "forecast", title: "Weather", unit: "°F", items: [{ label: "Mon", low: 3, high: 9, condition: "hail" }] }],
    ["forecast-hot", { kind: "forecast", title: "Weather", unit: "°F", items: [{ label: "Mon", low: 3, high: 1000, condition: "sun" }] }],
    ["forecast-long", { kind: "forecast", title: "Weather", unit: "°F", items: Array.from({ length: 11 }, (_, i) => ({ label: "D" + i, low: 1, high: 2, condition: "fog" })) }],
    ["forecast-empty", { kind: "forecast", title: "Weather", unit: "°F", items: [] }],
    ["groceries", { kind: "groceries", title: "Shop", items: [{ label: "Milk", aisle: "Dairy" }, { label: "Kale", aisle: "Aisle 10" }, { label: "Rice", aisle: "Aisle 2" }, { label: "Misc" }, { label: "Apples", aisle: "produce" }, { label: "Eggs", aisle: "Dairy" }] }],
    ["groceries-aisle-long", { kind: "groceries", title: "Shop", items: [{ label: "Milk", aisle: "x".repeat(49) }] }],
    ["groceries-aisle-case", { kind: "groceries", title: "Shop", items: [{ label: "a", aisle: "b" }, { label: "b", aisle: "B" }, { label: "c", aisle: "a" }, { label: "d", aisle: "A" }, { label: "e", aisle: "10" }, { label: "f", aisle: "9" }, { label: "g", aisle: "Z-1" }, { label: "h", aisle: "z 1" }] }],
    ["agenda", { kind: "agenda", title: "Today", items: [event({ label: "Later", at: 1_768_490_000_000, until: 1_768_491_000_000, url: "https://meet.example.com/abc?pwd=1" }), event({ detail: "Room 4" })] }],
    ["agenda-url-http", { kind: "agenda", title: "Today", items: [event({ url: "http://meet.example.com/abc" })] }],
    ["agenda-url-user", { kind: "agenda", title: "Today", items: [event({ url: "https://user:pw@meet.example.com/abc" })] }],
    ["agenda-url-at", { kind: "agenda", title: "Today", items: [event({ url: "https://meet.example.com@evil.example/abc" })] }],
    ["agenda-url-space", { kind: "agenda", title: "Today", items: [event({ url: "https://meet.example.com/a b" })] }],
    ["agenda-url-backslash", { kind: "agenda", title: "Today", items: [event({ url: "https://meet.example.com\\abc" })] }],
    ["agenda-url-nohost", { kind: "agenda", title: "Today", items: [event({ url: "https:///abc" })] }],
    ["agenda-url-upper", { kind: "agenda", title: "Today", items: [event({ url: "HTTPS://Meet.Example.com/A?x=1#top" })] }],
    ["agenda-url-long", { kind: "agenda", title: "Today", items: [event({ url: "https://meet.example.com/" + "a".repeat(1100) })] }],
    ["agenda-url-garbage", { kind: "agenda", title: "Today", items: [event({ url: "not a url" })] }],
    ["agenda-seconds", { kind: "agenda", title: "Today", items: [event({ at: 1_768_480, until: 1_768_481 })] }],
    ["agenda-backwards", { kind: "agenda", title: "Today", items: [event({ until: 1_768_479_000_000 })] }],
    ["agenda-float", { kind: "agenda", title: "Today", items: [event({ at: 1_768_480_000_000.5 })] }],
    ["agenda-string-time", { kind: "agenda", title: "Today", items: [event({ at: "1768480000000" })] }],
    ["agenda-far", { kind: "agenda", title: "Today", items: [event({ until: 20_000_000_000_000 })] }],
    ["art", { kind: "list", title: "Art", items: [{ label: "A" }], art: { palette: { bg: "#112233", fg: "#ffffff", accent: "#ffcc00" }, background: "#112233", layers: [{ type: "ring", cx: 50, cy: 50, r: 30, bind: "first", fill: "#ffcc00" }] } }],
    ["art-bad", { kind: "list", title: "Art", items: [{ label: "A" }], art: { layers: [{ type: "blob" }] } }],
    ["art-style", { kind: "list", title: "Art", style: "meadow", items: [{ label: "A" }], art: { palette: { bg: "#112233", fg: "#ffffff" }, background: "#112233", layers: [] } }],
    ["icon", { kind: "list", title: "Icon", items: [{ label: "A" }], icon: { name: "basket" } }],
    ["icon-bad", { kind: "list", title: "Icon", items: [{ label: "A" }], icon: { name: "Basket!" } }],
    ["icon-unknown", { kind: "list", title: "Icon", items: [{ label: "A" }], icon: { name: "zzzzz" } }],
    ["icon-null", { kind: "list", title: "Icon", items: [{ label: "A" }], icon: null }],
    ["icon-ring", { kind: "list", title: "Icon", items: [{ label: "A" }], icon: { name: "book-open", position: "ring" } }],
    ["source", { kind: "list", title: "Src", items: [{ label: "A" }], source: "Calendar" }],
    ["source-long", { kind: "list", title: "Src", items: [{ label: "A" }], source: "C".repeat(81) }],
    ["connected", { kind: "metric", title: "Steps", items: [{ label: "A", value: 1 }], source: "Health", readTool: "mcp__health__steps_today", refresh: "Read today's steps." }],
    ["connected-botkins", { kind: "metric", title: "Steps", items: [{ label: "A", value: 1 }], source: "Health", readTool: "mcp__botkins__health__steps", refresh: "Read." }],
    ["connected-prefix", { kind: "metric", title: "Steps", items: [{ label: "A", value: 1 }], source: "Health", readTool: "botkins_steps", refresh: "Read." }],
    ["connected-long-name", { kind: "metric", title: "Steps", items: [{ label: "A", value: 1 }], source: "Health", readTool: "mcp__" + "s".repeat(40) + "__" + "t".repeat(40), refresh: "Read." }],
    ["connected-no-source", { kind: "metric", title: "Steps", items: [{ label: "A", value: 1 }], readTool: "steps", refresh: "Read." }],
    ["connected-score", { kind: "score", title: "Game", items: [{ label: "H" }, { label: "A" }], source: "Sports", readTool: "score", refresh: "Read." }],
    ["connected-bad-name", { kind: "metric", title: "Steps", items: [{ label: "A", value: 1 }], source: "H", readTool: "steps today", refresh: "Read." }],
    ["connected-phone", { kind: "metric", title: "Steps", items: [{ label: "A", value: 1 }], source: "H", readTool: "phone_steps", refresh: "Read." }],
    ["connected-phone-mcp", { kind: "metric", title: "Steps", items: [{ label: "A", value: 1 }], source: "H", readTool: "phone_x__steps", refresh: "Read." }],
    ["connected-no-refresh", { kind: "metric", title: "Steps", items: [{ label: "A", value: 1 }], source: "H", readTool: "steps" }],
    ["connected-no-tool", { kind: "metric", title: "Steps", items: [{ label: "A", value: 1 }], source: "H", refresh: "Read." }],
    ["connected-long-refresh", { kind: "metric", title: "Steps", items: [{ label: "A", value: 1 }], source: "H", readTool: "steps", refresh: "r".repeat(801) }],
    ["layout-extra", { title: "Custom", layout: {}, data: {}, kind: "list" }],
    ["layout-no-title", { layout: {}, data: {} }],
    ["no-args", {}],
  ];
  for (const [name, args] of shortcuts) await add("shortcut " + name, D, [design(args)]);
  await add("shortcut: eight cards", (() => { const s = base(); s.runs[0].cards = Array.from({ length: 8 }, (_, i) => ({ id: "x" + i, replies: [] })); return s; })(), [design({ kind: "list", title: "Nine", items: [] })]);
  await add("shortcut: two in a turn", D, [design({ kind: "list", title: "One", items: [] }), design({ kind: "metric", title: "Two", items: [{ label: "a", value: 1 }] })]);

  // Where the tool is, and where it is not.
  const none = (name, run, extra = {}) => add("tool " + name, D, [{ op: "design", run, args: { kind: "list", title: "T", items: [] }, ...extra }]);
  await none("private chat", "run1");
  await none("group chat", "rung");
  await none("member chat", "runm");
  await none("routine chat", "runs");
  await none("refresh of nothing", "runr");
  await none("panel", "runp");
  await none("child", "run1", { child: true });
  await none("two people", "run1", { people: ["owner", "member-1"] });

  // A custom layout: checked, drawn, shown only by its review id.
  const T = (text, extra = {}) => ({ type: "Text", text, ...extra });
  const V = (children, extra = {}) => ({ type: "VStack", children, ...extra });
  const layout = { small: V([T("{{label}}")], { padding: 12 }), medium: V([T("{{label}}"), T("{{value}}")], { padding: 12 }), large: V([T("{{label}}"), T("{{value}}")], { padding: 12 }) };
  const data = { label: "Steps", value: 7421 };
  await add("layout review and show", D, [
    design({ title: "Custom", layout, data }),
    design({ reviewId: "$review" }),
    design({ reviewId: "$review" }),
  ]);
  await add("layout review replaced", D, [
    design({ title: "First", layout, data }),
    design({ title: "Second", layout, data: { label: "B", value: 2 } }),
    design({ reviewId: "$review" }),
  ]);
  await add("layout review plus extra key", D, [design({ title: "First", layout, data }), design({ reviewId: "$review", title: "x" })]);
  await add("layout review wrong id", D, [design({ title: "First", layout, data }), design({ reviewId: "nope" })]);
  await add("layout review dropped by next call", D, [design({ title: "First", layout, data }), design({ kind: "list", title: "Other", items: [] }), design({ reviewId: "$review" })]);
  await add("layout review without id", D, [design({ reviewId: "nothing" })]);
  await add("layout connected", D, [design({ title: "Custom", layout, data, source: "Health", readTool: "mcp__health__steps", refresh: "Read the steps." }), design({ reviewId: "$review" })]);
  await add("layout size", D, [design({ title: "Custom", layout, data, size: "large" }), design({ reviewId: "$review" })]);
  await add("layout bad data", D, [design({ title: "Custom", layout, data: { label: "sk-live-secret" } })]);
  await add("layout missing size", D, [design({ title: "Custom", layout: { small: layout.small }, data })]);
  await add("layout without data", D, [design({ title: "Custom", layout: { small: V([T("hi")], { padding: 12 }), medium: V([T("hi")], { padding: 12 }), large: V([T("hi")], { padding: 12 }) } })]);
  await add("layout contrast", D, [design({ title: "Custom", layout: { small: V([T("Low", { foreground: "#777777" })], { padding: 12, background: "#808080" }), medium: V([T("x")]), large: V([T("x")]) }, data: {} })]);

  // A saved widget: preview, save, refresh, publish, pause, remove.
  const request = (extra = {}) => ({ title: "Steps", size: "small", style: "ink", showNotes: true, showJoin: false, everyMinutes: 60, revision: 0, ...extra });
  const saved = (extra = {}) => withWidget(widgetOf({ revision: NOW - HOUR, everyMinutes: 60, ...extra }));
  await add("save: enable updates", withWidget(widgetOf()), [
    { op: "save", chat: "c1", id: "w1", request: request() },
    { op: "views" },
    { op: "binding", run: "runr" },
    { op: "design", run: "runr", read: true, args: { items: [{ label: "Steps", value: 99 }] } },
    { op: "binding", run: "runr" },
    { op: "design", run: "runr", read: true, args: { items: [{ label: "Steps", value: 100 }] } },
    { op: "dispatch", chat: "r1" },
  ]);
  await add("save: every interval", withWidget(widgetOf()), [30, 180, 360, 1440].map((everyMinutes) => ({ op: "save", chat: "c1", id: "w1", request: request({ everyMinutes, revision: everyMinutes === 30 ? 0 : NOW + 0 }) })));
  await add("save: change and remove", withWidget(widgetOf()), [
    { op: "save", chat: "c1", id: "w1", request: request({ everyMinutes: 0 }) },
    { op: "views" },
    { op: "save", chat: "c1", id: "w1", request: request({ title: "Moves", size: "extraLarge", style: "lilac", showJoin: true, everyMinutes: 0, revision: NOW }) },
    { op: "views" },
    { op: "save", chat: "c1", id: "w1", request: { remove: true, revision: NOW + 1 } },
    { op: "save", chat: "c1", id: "w1", request: { remove: true, revision: NOW } },
    { op: "views" },
  ]);
  await add("save: refusals", withWidget(widgetOf()), [
    { op: "save", chat: "c1", id: "w1", request: request(), person: "member-1" },
    { op: "save", chat: "cg", id: "w1", request: request() },
    { op: "save", chat: "c1", id: "w1", request: request({ revision: 5 }) },
    { op: "save", chat: "c1", id: "nope", request: request() },
    { op: "save", chat: "r1", id: "w1", request: request() },
    { op: "save", chat: "c1", id: "w1", request: { remove: true, revision: 0 } },
    { op: "save", chat: "c1", id: "w1", request: request({ title: "" }) },
    { op: "save", chat: "c1", id: "w1", request: request({ title: "x".repeat(61) }) },
    { op: "save", chat: "c1", id: "w1", request: request({ title: "a\nb" }) },
    { op: "save", chat: "c1", id: "w1", request: request({ title: "sk-live-secret" }) },
    { op: "save", chat: "c1", id: "w1", request: request({ title: "a\u200bb" }) },
    { op: "save", chat: "c1", id: "w1", request: request({ everyMinutes: 45 }) },
    { op: "save", chat: "c1", id: "w1", request: request({ size: "gigantic" }) },
    { op: "save", chat: "c1", id: "w1", request: request({ extra: 1 }) },
    { op: "save", chat: "c1", id: "w1", request: request({ revision: -1 }) },
    { op: "save", chat: "c1", id: "w1", request: request({ revision: 0.5 }) },
    { op: "save", chat: "c1", id: "w1", request: null },
    { op: "save", chat: "c1", id: "w1", request: request({ icon: { name: "Nope!" } }) },
    { op: "save", chat: "c1", id: "w1", request: request({ icon: { name: "zzzzz" } }) },
    { op: "save", chat: "c1", id: "w1", request: request({ icon: { name: "basket", size: 5 } }) },
    { op: "save", chat: "unknown", id: "w1", request: request() },
  ]);
  await add("save: icon", withWidget(widgetOf()), [
    { op: "save", chat: "c1", id: "w1", request: request({ everyMinutes: 0, icon: { name: "basket", weight: "bold", position: "left", size: 40, color: "#ff8800" } }) },
    { op: "views" },
    { op: "save", chat: "c1", id: "w1", request: request({ everyMinutes: 0, size: "large", revision: NOW }) },
    { op: "save", chat: "c1", id: "w1", request: request({ everyMinutes: 0, size: "tall", icon: null, revision: NOW + 1 }) },
  ]);
  await add("save: not connected", withWidget(widgetOf({ readTool: undefined, refresh: undefined })), [{ op: "save", chat: "c1", id: "w1", request: request() }]);
  await add("save: archived chat", (() => { const s = withWidget(widgetOf()); s.chats[0].archived = true; return s; })(), [{ op: "save", chat: "c1", id: "w1", request: request() }]);
  await add("save: routine moved to a group", (() => { const s = withWidget(widgetOf()); s.chats[3].group = true; return s; })(), [{ op: "save", chat: "c1", id: "w1", request: request() }]);
  await add("save: twenty-five", (() => {
    const s = withWidget(widgetOf());
    s.runs[1].cards = Array.from({ length: 24 }, (_, i) => cardOf(widgetOf({ id: "k" + i, chatId: "cg", revision: 5 })));
    s.runs[1].chatId = "cg";
    return s;
  })(), [{ op: "save", chat: "c1", id: "w1", request: request() }]);
  await add("save: new routine", (() => { const s = withWidget(widgetOf()); s.chats.splice(3, 1); s.runs = s.runs.filter((r) => r.id !== "runr"); return s; })(), [{ op: "save", chat: "c1", id: "w1", request: request({ everyMinutes: 180 }) }]);
  await add("save: forecast prompt", withWidget(widgetOf({ kind: "forecast", unit: "°C", items: [{ label: "Mon", low: 1, high: 2, condition: "sun" }] })), [{ op: "save", chat: "c1", id: "w1", request: request() }]);
  await add("save: progress prompt", withWidget(widgetOf({ kind: "progress", unit: "pages", goal: 10, shape: "bar" })), [{ op: "save", chat: "c1", id: "w1", request: request() }]);
  await add("save: custom prompt", withWidget(widgetOf({ layout, data, drawing: { faces: {} }, items: [] })), [{ op: "save", chat: "c1", id: "w1", request: request({ revision: 0 }) }]);
  await add("save: custom with icon", withWidget(widgetOf({ layout, data, drawing: { faces: {} }, items: [] })), [{ op: "save", chat: "c1", id: "w1", request: request({ icon: { name: "basket" } }) }]);

  // A refresh turn.
  const refreshing = (extra = {}, widget = {}) => {
    const s = withWidget(widgetOf({ revision: 7, everyMinutes: 60, ...widget }));
    s.chats[3].schedules[0].enabled = true;
    s.runs.find((r) => r.id === "runr").widgetRevision = 7;
    Object.assign(s.runs.find((r) => r.id === "runr"), extra);
    return s;
  };
  const publish = (args, extra = {}) => ({ op: "publish", run: "runr", read: true, args, ...extra });
  await add("refresh: publish items", refreshing(), [
    { op: "binding", run: "runr" },
    publish({ items: [{ label: "Steps", value: 5 }] }, { read: false }),
    publish({ items: [{ label: "Steps", value: 5 }], data: {} }),
    publish({ data: {} }),
    publish({ items: [] }),
    publish({ items: [{ label: "Steps" }] }),
    publish({ items: [{ label: "Steps", value: 5, detail: "n" }] }),
    { op: "views" },
    publish({ items: [{ label: "Steps", value: 6 }] }),
  ]);
  await add("refresh: score and agenda", refreshing({}, { kind: "agenda", items: [] }), [publish({ items: [event({ url: "https://meet.example.com/x" })] }), { op: "views" }]);
  await add("refresh: widget changed", refreshing({ widgetRevision: 6 }), [{ op: "binding", run: "runr" }, publish({ items: [{ label: "S", value: 1 }] })]);
  await add("refresh: disabled routine", (() => { const s = refreshing(); s.chats[3].schedules[0].enabled = false; return s; })(), [{ op: "binding", run: "runr" }, publish({ items: [{ label: "S", value: 1 }] })]);
  await add("refresh: not a routine entry", (() => { const s = refreshing(); delete s.chats[3].schedules[0].routine; return s; })(), [{ op: "binding", run: "runr" }]);
  await add("refresh: other widget entry", (() => { const s = refreshing(); s.chats[3].schedules[0].widgetId = "w2"; return s; })(), [{ op: "binding", run: "runr" }]);
  await add("refresh: no rhythm", refreshing({}, { everyMinutes: 0 }), [{ op: "binding", run: "runr" }]);
  await add("refresh: source archived", (() => { const s = refreshing(); s.chats[0].archived = true; return s; })(), [{ op: "binding", run: "runr" }]);
  await add("refresh: routine archived", (() => { const s = refreshing(); s.chats[3].archived = true; return s; })(), [{ op: "binding", run: "runr" }]);
  await add("refresh: other bot", (() => { const s = refreshing(); s.chats[3].botId = "b2"; return s; })(), [{ op: "binding", run: "runr" }]);
  await add("refresh: routine is a group", (() => { const s = refreshing(); s.chats[3].group = true; return s; })(), [{ op: "binding", run: "runr" }]);
  await add("refresh: source is a member's", (() => { const s = refreshing(); s.chats[0].createdBy = "member-1"; return s; })(), [{ op: "binding", run: "runr" }]);
  await add("refresh: no schedule id", refreshing({ scheduleId: 9 }), [{ op: "binding", run: "runr" }]);
  await add("refresh: custom publish", refreshing({}, { layout, data, drawing: { faces: {} }, items: [] }), [
    publish({ items: [] }),
    publish({ data: { label: "Moves", value: 3 }, items: [] }),
    publish({ data: { label: "Moves", value: 3 } }),
    { op: "views" },
    publish({ data: { label: "More", value: 4 } }),
  ]);
  await add("refresh: custom bad data", refreshing({}, { layout, data, drawing: { faces: {} }, items: [] }), [publish({ data: { label: "sk-live-secret", value: 1 } }), publish({ data: { label: "x", value: 1 } })]);
  await add("refresh: dispatch", refreshing(), [{ op: "dispatch", chat: "r1", trigger: "manual" }]);
  await add("refresh: dispatch of a changed widget", refreshing({}, { revision: 8 }), [{ op: "dispatch", chat: "r1" }]);

  // Pausing, resuming and removing.
  const live = (extra = {}) => { const s = refreshing({}, extra); return s; };
  await add("switch off and on", live(), [
    { op: "switched", chat: "r1", enabled: false },
    { op: "binding", run: "runr" },
    { op: "switched", chat: "r1", enabled: true },
    { op: "binding", run: "runr" },
  ]);
  await add("switch on without a rhythm", live({ everyMinutes: 0 }), [{ op: "switched", chat: "r1", enabled: true }]);
  await add("switch off twice", live(), [{ op: "switched", chat: "r1", enabled: false }, { op: "switched", chat: "r1", enabled: false }, { op: "switched", chat: "r1", enabled: true }]);
  await add("switch a widget that is gone", (() => { const s = base(); return s; })(), [{ op: "switched", chat: "r1", enabled: false }, { op: "switched", chat: "r1", enabled: true }]);
  await add("remove chats", live(), [{ op: "removeChats", ids: ["c1"] }, { op: "views" }]);
  await add("remove the routine chat", live(), [{ op: "removeChats", ids: ["r1"] }, { op: "views" }]);
  await add("remove other chats", live(), [{ op: "removeChats", ids: ["cg", "cm"] }, { op: "views" }]);
  await add("remove a chat of an orphan routine", base(), [{ op: "removeChats", ids: ["cg"] }]);
  await add("views: notes and links", withWidget(widgetOf({ revision: 3, kind: "agenda", showNotes: false, showJoin: true, items: [{ label: "A", detail: "d", at: 1, until: 2, url: "https://x.example/a" }, { label: "B", at: 1, until: 2 }], layout: { small: {} }, data: { a: 1 } })), [{ op: "views" }]);
  await add("views: stale", withWidget(widgetOf({ revision: 3, kind: "agenda", showNotes: true, showJoin: true, stale: true, items: [{ label: "A", detail: "d", at: 1, until: 2, url: "https://x.example/a" }] })), [{ op: "views" }]);
  await add("views: other chats", (() => { const s = withWidget(widgetOf({ revision: 3, chatId: "cg" })); s.runs[0].cards = []; s.runs[1].cards = [cardOf(widgetOf({ revision: 3, chatId: "cg" }))]; return s; })(), [{ op: "views" }]);
  Date.now = realNow;
  write("home", [{ setups }, ...records]);
};
