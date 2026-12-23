// What the widgets show (src/state/widgetData.ts): each Botkin's state in the app's words, its
// newest chats, plans and limits, and one part for each paired computer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { missionSnapshot, offlineMission } from "../src/state/mission";
import { missionRoute } from "../src/features/open/missionRoute";
import { scopeId } from "../src/state/unified";
import { changedKinds, computerPart, nativeWidget, PANEL_WIDGET, panelHeadline, panelParts, sameSnapshot, widgetPrints, withComputer } from "../src/state/widgetData";
import { widgetArtwork } from "../../desktop/src/shared/widgetPreview";

const NOW = 1_795_200_000_000;

test("one snapshot supports every installed size, including custom art, without saving the catalog", () => {
  const widget = { id: "goal", chatId: "chat", kind: "progress", title: "Travel", goal: 5, shape: "bar", updatedAt: NOW,
    size: "medium", style: "ink", items: [{ label: "Trips", value: 1 }], showNotes: true, showJoin: false, revision: 1, everyMinutes: 0,
    art: { box: [340, 160], fit: "contain", anchor: "right", layers: [],
      small: { box: [160, 160], fit: "contain", anchor: "right", reserve: { side: "right", fraction: .42 },
        layers: [{ type: "circle", cx: 131, cy: 80, r: 25, fill: "#ffed78" }] } },
    icon: { name: "book", position: "right", weight: "regular" }, iconPaths: [{ d: "M 0 0 L 256 256 Z" }] } as const;
  const original = structuredClone(widget) as unknown as Parameters<typeof nativeWidget>[0];
  const saved = nativeWidget(original);
  assert.equal(saved, nativeWidget(original));
  assert.ok(saved.art && !saved.iconPaths && !saved.icon);
  for (const size of ["small", "medium", "large", "extraLarge", "tall"] as const) {
    const expected = widgetArtwork(original, { ...original, size });
    const actual = widgetArtwork(saved, { ...saved, size });
    assert.deepEqual(actual, expected);
    assert.equal(actual?.layers.filter(l => l.type === "path").length, 1);
  }
  assert.equal(saved.art.small?.reserve?.fraction, .42);
  assert.equal(original.art?.small?.layers.length, 1);
});

test("native widget snapshots keep the icon inside the reserved edge, with no extra catalog data", () => {
  const original = { id: "list", kind: "list", size: "small", style: "lilac", items: [{ label: "Oats" }],
    icon: { name: "basket", position: "left", weight: "regular", size: 96 },
    iconPaths: [{ d: "M 0 0 L 256 256 Z" }] };
  const part = computerPart(input({ widgets: [original] }));
  const saved = part.widgets![0];
  assert.ok(saved.art && !saved.iconPaths && !saved.icon);
  assert.equal(saved.art.reserve?.side, "left");
  const layer = saved.art.layers[0];
  assert.ok(layer.type === "path");
  const [, left, top, , right, bottom] = layer.d.split(" ").map(Number);
  assert.ok(left > 0 && top > 0 && right < saved.art.reserve!.fraction * saved.art.box[0] && bottom < saved.art.box[1]);
  assert.equal(layer.fill, "#604280");
  assert.equal("art" in original, false);
  assert.deepEqual(computerPart(input({ widgets: [original] })).widgets, part.widgets);
});

function source(host: string, overrides: Record<string, unknown> = {}) {
  const parts = input({ meta: { serverId: host, name: host, capabilities: [] }, live: live(), ...overrides });
  return { host, member: false, parts };
}

test("Mission ranks a private Main chat outside the previews over recent tasks, and decisions over that chat", () => {
  const { chats } = input();
  const main = { ...chats[0], main: true, id: "main", time: NOW - 50_000 };
  const task = { id: "t", title: chats[1].title, botId: main.botId, status: "done", updatedAt: NOW - 3000, result: "not for the widget" };
  const first = source("a", { chats: [...chats, { ...main, id: "other", time: NOW }, main], tasks: [task], live: live({ streams: { main: false } }) });
  const active = missionSnapshot([first], 1, NOW)!;
  assert.equal(active.state, "working");
  assert.equal(active.focus?.target.id, main.id);
  assert.equal(active.focus?.bot, first.parts.bots[0].name);
  assert.equal(active.outcome?.target.id, task.id);
  const history = offlineMission(active, new Set(['a']));
  assert.equal(history?.at, active.at);
  assert.equal(history?.state, 'offline');
  assert.equal(history?.focus, undefined);
  assert.equal(history?.outcome?.target.id, task.id);
  assert.equal(history?.working, 0);
  assert.equal(offlineMission(history, new Set()), undefined);
  assert.deepEqual(offlineMission(history, new Set(['a'])), history);
  assert.ok(!JSON.stringify(active).includes(task.result));
  const second = source("b", { live: input().live });
  const pending = missionSnapshot([first, second], 2, NOW)!;
  assert.equal(pending.state, "needs-you");
  assert.equal(pending.waiting, 1);
  assert.equal(pending.focus?.host, "b");
  assert.equal(pending.focus?.target.id, "q");
  assert.deepEqual(missionRoute({ host: "b", ...pending.focus!.target, at: undefined }, "b", false, second.parts), { kind: "request", id: "q", chatId: "week" });
  assert.ok(!JSON.stringify(pending).includes(second.parts.live.requests[0].title));
  first.parts.live = live();
  assert.equal(missionSnapshot([first], 1, NOW)?.state, "completed");
  assert.equal(missionSnapshot([first], 1, NOW + 86_400_000)?.state, "idle");
});

test("Mission refuses unresolved membership and mismatched hosts, marks partial coverage, and skips optional cards", () => {
  const a = source("a");
  assert.equal(missionSnapshot([{ ...a, member: true }], 1, NOW), undefined);
  assert.equal(missionSnapshot([{ ...a, host: "b" }], 1, NOW), undefined);
  const action = { kind: "question", optional: true, time: NOW, at: 0, key: "k" };
  a.parts.chats[0].inboxActions = [action];
  const quiet = missionSnapshot([a], 2, NOW)!;
  assert.equal(quiet.partial, true);
  assert.equal(quiet.state, "idle");
  action.optional = false;
  const focus = missionSnapshot([a], 1, NOW)!.focus!;
  assert.equal(focus.target.at, 0);
  assert.deepEqual(missionRoute({ host: a.host, kind: "chat", id: focus.target.id, at: "0" }, "a", false, a.parts), { kind: "chat", id: focus.target.id, at: "0" });
});

test("Mission routes local IDs only within their original host and never answers a request", () => {
  const key = scopeId("b", "x");
  const parts = { tasks: [{ id: "x" }, { id: key }], live: live({ requests: [{ id: key, nodeJob: true }] }), workflowRuns: [{ id: key, workflowId: "wf" }] } as any;
  const tap = { host: "b", kind: "task", id: "x" };
  assert.equal(missionRoute(tap, "a", false, parts), undefined);
  assert.equal(missionRoute({ ...tap, id: key }, "a", true, parts), undefined);
  assert.deepEqual(missionRoute(tap, "a", true, parts), { kind: "task", id: key });
  assert.deepEqual(missionRoute({ ...tap, kind: "request" }, "a", true, parts), { kind: "node", id: key });
  assert.deepEqual(missionRoute({ ...tap, kind: "workflow" }, "a", true, parts), { kind: "workflow", id: "wf", runId: key });
  assert.equal(missionRoute({ ...tap, kind: "chat" }, "a", true, parts), undefined);
});

test("Only Mission reloads when task outcomes change or a quiet snapshot needs renewal", () => {
  const base = withComputer(undefined, "a", computerPart(input()), ["a"], NOW);
  const mission = missionSnapshot([source("a")], 1, NOW)!;
  const before = widgetPrints({ ...base, mission });
  const change = (at: number) => changedKinds(before, widgetPrints({ ...base, mission: { ...mission, at } }));
  assert.deepEqual(change(mission.at + 1), []);
  assert.deepEqual(change(mission.at + 600), ["BotkinsMission"]);
  const tasks = [{ id: "t", title: "t", status: "done", updatedAt: NOW }];
  const done = missionSnapshot([source("a", { tasks })], 1, NOW);
  assert.deepEqual(changedKinds(before, widgetPrints({ ...base, mission: done })), ["BotkinsMission"]);
  assert.deepEqual(changedKinds(before, widgetPrints(base)), ["BotkinsMission"]);
});
const look = () => ({ head: "tinker", palette: "original", eyes: "oval" });
const live = (over: Record<string, unknown> = {}) => ({ streams: {}, thinking: {}, intents: {}, speakers: {}, queued: {}, requests: [], active: [], ...over }) as any;

function input(over: Record<string, unknown> = {}) {
  return {
    name: "Demo Mac",
    bots: [
      { id: "patch", name: "Patch", role: "Coding partner", model: { provider: "claude", model: "claude-fable-5-2" } },
      { id: "mira", name: "Mira", role: "Chief of staff", pinned: true },
      { id: "echo", name: "Echo", role: "Meeting notes", hidden: true },
    ],
    chats: [
      { id: "login", botId: "patch", title: "Fix login refresh", time: NOW - 1000, count: 4 },
      { id: "log", botId: "patch", title: "Update changelog", time: NOW - 9000, count: 2, model: { provider: "copilot", model: "gpt-5.5" } },
      { id: "week", botId: "mira", title: "Plan next week", time: NOW - 5000, count: 1 },
      { id: "routine", botId: "mira", title: "Morning brief", time: NOW, count: 1, schedules: [{ id: 1, routine: true }] },
    ],
    runs: [
      { id: "r1", chatId: "login", title: "", status: "Working", time: NOW - 134_000 },
      { id: "r2", chatId: "log", title: "", status: "Completed", time: NOW - 600_000, finished: NOW - 540_000 },
      { id: "r3", chatId: "week", title: "", status: "Working", time: NOW - 60_000 },
    ],
    live: live({ streams: { login: false, week: false }, intents: { login: "Running the tests" }, active: ["login", "week"], requests: [{ id: "q", chatId: "week", botId: "mira", kind: "question", title: "Which day works for the team review?" }] }),
    models: [{ id: "claude-fable-5-2", name: "Fable 5.2", provider: "claude" }],
    look,
    now: NOW,
    ...over,
  } as any;
}

test("each Botkin as a widget draws it: pinned first, hidden left out, its state in the app's words", () => {
  const part = computerPart(input());
  assert.deepEqual(part.bots.map((bot) => bot.id), ["mira", "patch"]);
  const [mira, patch] = part.bots;
  assert.equal(mira.state, "needs-input");
  assert.equal(mira.label, "Needs you");
  assert.equal(mira.ask, "Which day works for the team review?");
  assert.deepEqual(mira.chat, { id: "week", title: "Plan next week", startedAt: (NOW - 60_000) / 1000 });
  assert.equal(patch.state, "coding");
  assert.equal(patch.label, "Coding…");
  assert.equal(patch.provider, "claude");
  assert.deepEqual(patch.chat, { id: "login", title: "Fix login refresh", startedAt: (NOW - 134_000) / 1000 });
  assert.equal(part.models["claude-fable-5-2"], "Fable 5.2");
  // An idle Botkin shows its role.
  const quiet = computerPart(input({ live: live() }));
  assert.equal(quiet.bots[1].label, "Coding partner");
  assert.equal(quiet.bots[1].chat, undefined);
});

test("the widget links only a current request and hides its secure title", () => {
  const req = { id: 'fresh', botId:'patch', chatId:'login',kind:'secure',title:'Fixture private text' };
  const part=computerPart(input({live:live({requests:[{...req,id:'old',expiresAt:1},req]})}));
  const patch=part.bots.find(b=>b.id==='patch')!;
  assert.equal(patch.requestId,'fresh');
  assert.equal(patch.ask,'Open Botkins for secure input.');
  assert.ok(!JSON.stringify(part).includes(req.title));
  const stale=computerPart(input({live:live({requests:[{...req,expiresAt:1}]})}));
  assert.equal(stale.bots.find(b=>b.id==='patch')!.requestId,undefined);
});

test("a Botkin's newest chats, without routines, each with its own model and state", () => {
  const part = computerPart(input());
  assert.deepEqual(part.chats.patch, [
    { id: "login", title: "Fix login refresh", provider: "claude", state: "working", label: "Coding…", startedAt: (NOW - 134_000) / 1000 },
    { id: "log", title: "Update changelog", provider: "copilot", state: "done", label: "Done", startedAt: (NOW - 600_000) / 1000, finishedAt: (NOW - 540_000) / 1000 },
  ]);
  assert.deepEqual(part.chats.mira.map((chat) => [chat.id, chat.state, chat.label]), [["week", "needs-you", "Needs you"]]);
});

test("a Botkin's chats are grouped once: ties keep their order, group/panel/routine/archived chats and hidden bots are left out, a request in another chat and an active chat below third are still found", () => {
  const chats = [
    { id: "p-old", botId: "patch", title: "Old", time: NOW - 9000, count: 1 },
    { id: "p-tie-a", botId: "patch", title: "Tie A", time: NOW - 2000, count: 1 },
    { id: "p-archived", botId: "patch", title: "Archived", time: NOW, count: 1, archived: true },
    { id: "p-tie-b", botId: "patch", title: "", time: NOW - 2000, count: 1 },
    { id: "p-group", botId: "patch", title: "Group", time: NOW, count: 1, botIds: ["patch", "mira"] },
    { id: "p-panel", botId: "patch", title: "Panel", time: NOW, count: 1, panelId: "x" },
    { id: "p-new", botId: "patch", title: "Newest", time: NOW - 1000, count: 1 },
    { id: "p-tie-c", botId: "patch", title: "Tie C", time: NOW - 2000, count: 1 },
    { id: "m-routine", botId: "mira", title: "Brief", time: NOW, count: 1, schedules: [{ id: 1, routine: true }] },
    { id: "m-chat", botId: "mira", title: "Mira chat", time: NOW - 3000, count: 1 },
    { id: "e-chat", botId: "echo", title: "Echo chat", time: NOW, count: 1 },
    { id: "m-asked", botId: "mira", title: "Asked here", time: NOW - 4000, count: 1, botIds: ["mira", "patch"] },
  ];
  const runs = [{ id: "r", chatId: "p-old", title: "", status: "Working", time: NOW - 30_000 }];
  // Patch works in its fifth-newest chat; Mira asks in a group chat that is not one of her own.
  const state = live({ streams: { "p-old": false }, intents: { "p-old": "Running the tests" }, active: ["p-old"], requests: [{ id: "q", chatId: "m-asked", botId: "mira", kind: "question", title: "Which one?" }] });
  const part = computerPart(input({ chats, runs, live: state }));
  assert.deepEqual(part, {
    name: "Demo Mac",
    at: NOW / 1000,
    bots: [
      { id: "mira", name: "Mira", role: "Chief of staff", head: "tinker", palette: "original", eyes: "oval", state: "needs-input", label: "Needs you", pinned: true, chat: { id: "m-asked", title: "Asked here" }, ask: "Which one?", requestId: "q" },
      { id: "patch", name: "Patch", role: "Coding partner", head: "tinker", palette: "original", eyes: "oval", provider: "claude", state: "coding", label: "Coding…", chat: { id: "p-old", title: "Old", startedAt: (NOW - 30_000) / 1000 } },
    ],
    chats: {
      mira: [{ id: "m-chat", title: "Mira chat", state: "idle", label: "" }],
      patch: [
        { id: "p-new", title: "Newest", provider: "claude", state: "idle", label: "" },
        { id: "p-tie-a", title: "Tie A", provider: "claude", state: "idle", label: "" },
        { id: "p-tie-b", title: "New chat", provider: "claude", state: "idle", label: "" },
      ],
    },
    models: { "claude-fable-5-2": "Fable 5.2" },
  });
});

test("one part for each paired computer; usage and model names stay when a look has none", () => {
  const usage = { items: [{ provider: "claude", limits: [{ id: "weekly", label: "Weekly", percentRemaining: 7 }] }], fetchedAt: NOW - 60_000 };
  const first = withComputer(undefined, "mac", computerPart(input({ usage })), ["mac", "box"], NOW);
  assert.equal(first.inUse, "mac");
  assert.equal(first.computers.mac.usage![0].provider, "claude");
  assert.equal(first.computers.mac.usageAt, (NOW - 60_000) / 1000);
  const box = withComputer(first, "box", computerPart(input({ name: "Box", models: undefined })), ["mac", "box"], NOW + 1000);
  assert.deepEqual(Object.keys(box.computers).sort(), ["box", "mac"]);
  assert.equal(box.inUse, "box");
  const again = withComputer(box, "mac", computerPart(input({ models: [] })), ["mac"], NOW + 2000);
  assert.deepEqual(Object.keys(again.computers), ["mac"], "an unpaired computer's part is dropped");
  assert.equal(again.computers.mac.usage![0].provider, "claude", "the last usage is kept");
  assert.equal(again.computers.mac.models["claude-fable-5-2"], "Fable 5.2", "and the model names");
  assert.ok(sameSnapshot(again, { ...again, at: again.at + 50 }));
  // The same content written in another key order is the same snapshot; a computer added is not.
  assert.ok(sameSnapshot(first, again));
  assert.ok(!sameSnapshot(first, box));
});

test("a panel's widget says the one thing the panel says: its number and a line, never something made up", () => {
  const headline = (blocks: unknown[], last?: unknown) => panelHeadline({ blocks, last } as any);
  // A metric: its value, and its note (else its label).
  assert.deepEqual(headline([{ type: "markdown", text: "## Signups" }, { type: "metric", label: "This week", value: "1,284", note: "+12% on last week" }]), { value: "1,284", note: "+12% on last week" });
  assert.deepEqual(headline([{ type: "metric", label: "This week", value: "1,284" }]), { value: "1,284", note: "This week" });
  // A progress, when there is no metric.
  assert.deepEqual(headline([{ type: "progress", label: "Words", value: 3420, max: 5000 }]), { value: "3,420 of 5,000", note: "Words" });
  // Otherwise what its first block says: the top bar, a line's newest value, a list's first item, a row, badges, a line of text.
  assert.deepEqual(headline([{ type: "bars", label: "Deals by stage", items: [{ label: "Lead", value: 14 }, { label: "Won", value: 3 }] }]), { value: "14", note: "Lead" });
  assert.deepEqual(headline([{ type: "line", label: "Daily", labels: ["Mon", "Tue"], series: [{ name: "Signups", values: [180, 210.456] }] }]), { value: "210.46", note: "Daily" });
  assert.deepEqual(headline([{ type: "list", items: ["- **Press kit** is ready", "Changelog"] }]), { note: "Press kit is ready" });
  assert.deepEqual(headline([{ type: "table", columns: ["Plan", "Price"], rows: [["Team", "$19"], ["Solo", "$9"]] }]), { note: "Team · $19" });
  assert.deepEqual(headline([{ type: "badges", items: [{ label: "2 at risk", tone: "warning" }, { label: "On pace", tone: "positive" }] }]), { note: "2 at risk · On pace" });
  assert.deepEqual(headline([{ type: "markdown", text: "\n# Launch week\nMore." }]), { note: "Launch week" });
  // An app panel says what a person last did in it; one nobody touched says nothing.
  assert.deepEqual(headline([{ type: "html", frame: "f", height: 200 }], { by: "m1", name: "Maya Chen", label: "Ticked Press kit", at: 1 }), { note: "Maya ticked Press kit" });
  assert.deepEqual(headline([{ type: "html", frame: "f", height: 200 }]), {});
  assert.deepEqual(headline([]), {});
  // Long text is cut for a widget.
  assert.equal(headline([{ type: "markdown", text: "x".repeat(300) }]).note!.length, PANEL_WIDGET.note);
});

test("the panels a widget can show: pinned spaces first, a space not read again keeps what it had, a space that is gone takes its panels", () => {
  const space = (id: string, pinned: boolean, more: Record<string, unknown> = {}) => ({ id, name: id, mine: true, by: { id: "owner", name: "Alex" }, pinned, ...more });
  const panel = (id: string, more: Record<string, unknown> = {}) => ({ id, title: "Panel " + id, botId: "mira", updatedAt: NOW - 60_000, hidden: false, blocks: [{ type: "metric", label: "L", value: id.toUpperCase() }], ...more });
  const title = (one: { name: string }) => "Space " + one.name;
  const bots = [{ id: "mira", name: "Mira", role: "Chief of staff" }];
  const spaces = [space("more", false), space("today", true), space("launch", true)];
  const first = panelParts(spaces, { today: [panel("a"), panel("b", { hidden: true })], more: [panel("c", { botId: "gone" })] }, bots, look, title);
  // Pinned first, hidden left out, the bot's Botkin (a made-up one when the bot is not known), times in seconds.
  assert.deepEqual(first.map((one) => [one.id, one.spaceId, one.space, one.title, one.value, one.head]), [["a", "today", "Space today", "Panel a", "A", "tinker"], ["c", "more", "Space more", "Panel c", "C", "ripple"]]);
  assert.equal(first[0].at, Math.floor((NOW - 60_000) / 1000));
  // After a restart the phone has read only Launch: Today and More keep the panels the widgets had.
  const next = panelParts(spaces, { launch: [panel("d")] }, bots, look, title, first);
  assert.deepEqual(next.map((one) => one.id), ["a", "d", "c"]);
  // A space read again shows what it holds now, and a space that is gone takes its panels with it.
  const later = panelParts([space("today", true)], { today: [panel("b")] }, bots, look, title, next);
  assert.deepEqual(later.map((one) => one.id), ["b"]);
  // At most so many panels.
  const many = panelParts([space("today", true)], { today: Array.from({ length: 40 }, (_, i) => panel("p" + i)) }, bots, look, title);
  assert.equal(many.length, PANEL_WIDGET.panels);
  // They are part of a computer's part of the snapshot, and nothing is there for a computer without spaces.
  assert.deepEqual(computerPart({ ...input(), panels: first }).panels, first);
  assert.equal("panels" in computerPart(input()), false);
  assert.equal("panels" in computerPart({ ...input(), panels: [] }), false);
});

test("custom four-color palettes and downloaded faces are preserved on bot and panel widgets", () => {
  const faceId = "face-" + "a".repeat(64);
  const custom = ["#2B6CB0", "#F6AD55", "#FFF5EB", "#1A202C"] as const;
  const looks: Record<string, { head: string; palette: string; eyes?: string; colors?: readonly string[] }> = {
    mira: { head: faceId, palette: "custom", eyes: "wink", colors: custom },
    patch: { head: "orbit", palette: "terracotta", eyes: "curious", colors: custom },
  };
  const part = computerPart(input({ look: (bot: { id: string }) => looks[bot.id] ?? look() }));
  const [mira, patch] = part.bots;
  assert.equal(mira.head, faceId);
  assert.equal(mira.palette, "custom");
  assert.equal(mira.eyes, "wink");
  assert.deepEqual(mira.colors, ["#2b6cb0", "#f6ad55", "#fff5eb", "#1a202c"]);
  // Non-custom palettes never attach colors.
  assert.equal(patch.palette, "terracotta");
  assert.equal("colors" in patch, false);

  // Panels carry their bot's custom colors and downloaded face too.
  const space = { id: "today", name: "Today", mine: true, by: { id: "owner", name: "Alex" }, pinned: true };
  const panel = { id: "p1", title: "Status", botId: "mira", updatedAt: NOW - 1000, hidden: false, blocks: [] };
  const panels = panelParts([space], { today: [panel] }, [{ id: "mira", name: "Mira", role: "Chief of staff" }], (bot) => looks[bot.id] ?? look(), (s) => s.name);
  assert.equal(panels[0].head, faceId);
  assert.equal(panels[0].palette, "custom");
  assert.deepEqual(panels[0].colors, ["#2b6cb0", "#f6ad55", "#fff5eb", "#1a202c"]);

  // Malformed custom colors are dropped rather than written into widgets.json.
  const bad = computerPart(input({ look: () => ({ head: "beacon", palette: "custom", colors: ["#123", "#222222", "#333333", "#444444"] }) }));
  assert.equal("colors" in bad.bots[0], false);

  // Snapshot diff catches a custom color change.
  const snapA = withComputer(undefined, "mac", part, ["mac"], NOW);
  const altered = computerPart(
    input({
      look: (bot: { id: string }) => (bot.id === "mira" ? { head: faceId, palette: "custom", eyes: "wink", colors: ["#111111", "#222222", "#333333", "#444444"] } : looks[bot.id] ?? look()),
    }),
  );
  const snapB = withComputer(undefined, "mac", altered, ["mac"], NOW);
  assert.equal(sameSnapshot(snapA, snapB), false);
});

test("only the widget kinds whose data changed are reloaded, and nothing is written in front when none is installed", async () => {
  const { changedKinds, widgetPrints, widgetWrite } = await import("../src/state/widgetData");
  const usage = { items: [{ provider: "claude", limits: [{ id: "weekly", label: "Weekly", percentRemaining: 7 }] }], fetchedAt: NOW - 60_000 };
  const a = withComputer(undefined, "mac", computerPart(input({ usage })), ["mac"], NOW);
  const later = withComputer(undefined, "mac", computerPart(input({ usage })), ["mac"], NOW + 5000);
  assert.deepEqual(changedKinds(widgetPrints(a), widgetPrints(later)), [], "the time written alone changes nothing");
  const lessUsage = withComputer(undefined, "mac", computerPart(input({ usage: { ...usage, fetchedAt: NOW } })), ["mac"], NOW);
  assert.deepEqual(changedKinds(widgetPrints(a), widgetPrints(lessUsage)), ["BotkinsBot", "BotkinsUsage"]);
  const quiet = withComputer(undefined, "mac", computerPart(input({ usage, live: live() })), ["mac"], NOW);
  assert.deepEqual(changedKinds(widgetPrints(a), widgetPrints(quiet)), ["BotkinsBot", "BotkinsCrew"]);
  const custom = withComputer(a, "mac", computerPart(input({ usage, widgets: [{ id: "groceries", items: [{ label: "Oats" }] }] })), ["mac"], NOW);
  assert.deepEqual(changedKinds(widgetPrints(a), widgetPrints(custom)), ["BotkinsCustom"]);
  assert.deepEqual(changedKinds(widgetPrints(custom), widgetPrints(a)), ["BotkinsCustom"]);
  // Planning a write.
  assert.deepEqual(widgetWrite([], ["BotkinsCrew"], true), { write: false });
  assert.deepEqual(widgetWrite(["BotkinsBot", "BotkinsCrew"], ["BotkinsCrew"], true), { write: true, reload: ["BotkinsCrew"] });
  assert.deepEqual(widgetWrite(["BotkinsBot"], [], true), { write: false }, "no widget on show: nothing written while in front");
  assert.deepEqual(widgetWrite(["BotkinsBot"], [], false), { write: true, reload: [] }, "in the background the file is still kept for the Share sheet and Live Activities");
  assert.deepEqual(widgetWrite(["BotkinsBot"], null, true), { write: true, reload: ["BotkinsBot"] }, "unknown: as before");
});

test("unified snapshot updates keep inUse pinned to the active host across pooled computers", () => {
  const macPart = computerPart(input({ name: "Mac Studio" }));
  const vpsPart = computerPart(input({ name: "Cloud VPS" }));
  const step1 = withComputer(undefined, "mac", macPart, ["mac", "vps"], NOW, "mac");
  const step2 = withComputer(step1, "vps", vpsPart, ["mac", "vps"], NOW, "mac");
  assert.equal(step2.inUse, "mac");
  assert.deepEqual(Object.keys(step2.computers).sort(), ["mac", "vps"]);
  // Updating the active host first or second still keeps inUse pinned to the active host.
  const reversed = withComputer(withComputer(undefined, "vps", vpsPart, ["mac", "vps"], NOW, "mac"), "mac", macPart, ["mac", "vps"], NOW, "mac");
  assert.equal(reversed.inUse, "mac");
  assert.ok(sameSnapshot(step2, reversed));
});
