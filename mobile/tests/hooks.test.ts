// Standalone hooks on the phone ("hooks-v1", "hooks-market-v1"): the editor's logic, who sees the
// pages, how the calls are routed, the demo computer's in-memory hooks, and the list and editor as
// they render. No hook command is ever run: the demo computer only pretends.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement as el } from "react";
import { act } from "react-test-renderer";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { allowsRoute, directory, settingsResults } from "../src/features/settings/directory";
import { installBotSelection } from "../src/features/settings/installBotSelection";
import { marketCategories } from "../src/features/market/catalog";
import {
  commandChanged,
  conditionsOrEvery,
  draftDirty,
  draftFromHook,
  draftProblem,
  type Hook,
  HOOK_EVENT_INFO,
  HOOK_STARTERS,
  hookInput,
  hookListingBadge,
  hookPatch,
  hookRowLines,
  hooksGate,
  hooksTitle,
  newDraft,
  runFacts,
  runWarning,
  starterById,
} from "../src/features/hooks/model";
import { HOOK_MARKET_METHODS, HOOK_METHODS, routeMobileCall, SETTINGS_HOST_METHODS } from "../src/state/unified";
import { mount, phoneModule } from "./render-phone";

const hook = (more: Partial<Hook> = {}): Hook => ({
  id: "h1",
  name: "Format",
  event: "postToolUse",
  command: "npx prettier --write x",
  conditions: { tools: ["edit"], files: ["*.ts"] },
  bots: "all",
  timeoutSec: 10,
  enabled: true,
  revision: "r1",
  created: 1,
  updated: 1,
  by: "owner",
  runCount: 0,
  ...more,
});

test("a starter fills the editor and is saved only as the person left it", () => {
  assert.equal(HOOK_STARTERS.length, 3);
  const draft = newDraft(starterById("format-ts"));
  assert.equal(draft.event, "postToolUse");
  assert.equal(draft.tools, "edit, write, patch");
  assert.equal(draft.bots, "all");
  assert.equal(draftProblem(draft), null);
  const input = hookInput(draft);
  assert.deepEqual(input.conditions, { tools: ["edit", "write", "patch"], files: ["*.ts", "*.tsx"] });
  assert.equal(input.timeoutSec, 10);
  // A new hook always carries a warning: its command will run once saved.
  assert.equal(commandChanged(undefined, draft), true);
  assert.match(runWarning(undefined, draft, "Studio").title, /will run on Studio/);
  assert.equal(starterById("nope"), undefined);
});

test("tool and file conditions are sent only for a tool event", () => {
  const draft = { ...newDraft(starterById("format-ts")), event: "agentStop" as const };
  assert.equal(hookInput(draft).conditions, null);
  assert.equal(conditionsOrEvery("agentStop", undefined), "Every time");
  assert.equal(conditionsOrEvery("preToolUse", undefined), "Every tool call");
  assert.equal(hookInput({ ...draft, event: "preToolUse", tools: " ", files: "" }).conditions, null);
  // Hidden tools and files don't keep a hook from saving.
  assert.equal(draftProblem(draft), null);
});

test("the editor checks the name, command, bots and time limit", () => {
  const ok = newDraft(starterById("block-env"));
  assert.match(draftProblem({ ...ok, name: " " }) ?? "", /name/i);
  assert.match(draftProblem({ ...ok, command: "" }) ?? "", /command/i);
  assert.match(draftProblem({ ...ok, bots: [] }) ?? "", /bot/i);
  assert.match(draftProblem({ ...ok, timeout: "31" }) ?? "", /0\.25 to 30/);
  assert.match(draftProblem({ ...ok, timeout: "abc" }) ?? "", /0\.25 to 30/);
  assert.equal(draftProblem({ ...ok, timeout: "2,5" }), null);
  assert.equal(hookInput({ ...ok, timeout: "2,5" }).timeoutSec, 2.5);
});

test("Save sends only what changed, and a new command is said to run", () => {
  const saved = hook({ bots: ["b2", "b1"] });
  const start = draftFromHook(saved);
  assert.deepEqual(hookPatch(saved, start), {});
  assert.equal(draftDirty(saved, start, start), false);
  assert.equal(commandChanged(saved, start), false);
  // Choosing the same bots in another order is no change.
  assert.deepEqual(hookPatch(saved, { ...start, bots: ["b1", "b2"] }), {});
  assert.deepEqual(hookPatch(saved, { ...start, bots: "all" }), { bots: "all" });
  assert.deepEqual(hookPatch(saved, { ...start, files: "" }), { conditions: { tools: ["edit"] } });
  assert.deepEqual(hookPatch(saved, { ...start, event: "agentStop" }), { event: "agentStop", conditions: null });
  assert.deepEqual(hookPatch(saved, { ...start, description: "Tidy" }), { description: "Tidy" });
  const edited = { ...start, command: "npx prettier --check x" };
  assert.deepEqual(hookPatch(saved, edited), { command: "npx prettier --check x" });
  assert.equal(commandChanged(saved, edited), true);
  assert.match(runWarning(saved, edited, "Studio").title, /changes what runs on Studio/);
  assert.match(runWarning(saved, { ...edited, enabled: false }, "Studio").text, /switched on/);
});

test("a row and a run read the shared words", () => {
  const names = (id: string) => ({ b1: "Ana", b2: "Rex" })[id];
  assert.equal(hookRowLines(hook(), names), "After a tool runs · tools edit · files *.ts\nAll bots");
  assert.equal(hookRowLines(hook({ event: "agentStop", conditions: undefined, bots: ["b1", "gone"] }), names), "Bot finishes\nAna");
  assert.equal(hooksTitle([hook(), hook({ id: "h2", enabled: false })]), "2 hooks · 1 on");
  const run = { id: "r", hookId: "h1", revision: "r1", event: "postToolUse" as const, trigger: "event" as const, toolName: "edit", started: 0, ms: 1420, outcome: "failed" as const, code: 2 };
  assert.equal(runFacts(run, (ms) => ms + " ms"), "After a tool runs · Chat · edit · 1420 ms · exit 2");
  assert.equal(runFacts({ ...run, trigger: "test", toolName: undefined, outcome: "ok", code: 0 }, (ms) => ms + " ms"), "After a tool runs · Test · 1420 ms");
  assert.deepEqual(hookListingBadge({ installed: [{ id: "h", version: "1", enabled: true }], update: true }), { label: "Update available", tone: "warning" });
  assert.deepEqual(hookListingBadge({ installed: [{ id: "h", version: "1", enabled: true }] }), { label: "Installed", tone: "success" });
  assert.equal(hookListingBadge({}), null);
});

test("hooks are the owner's, on a computer that keeps them; others see Update or nothing", () => {
  assert.equal(hooksGate(["hooks-v1"], false), "open");
  assert.equal(hooksGate([], false), "update");
  assert.equal(hooksGate(undefined, false), "update");
  assert.equal(hooksGate(["hooks-v1"], true), "member");
  assert.equal(hooksGate(["hooks-v1"], false, "hooks-market-v1"), "update");
  assert.equal(hooksGate(["hooks-market-v1"], false, "hooks-market-v1"), "open");

  const owner = { owner: true, agents: true, manage: true, chat: true, tools: true, skills: true, ios: true, quiet: true, access: true, capabilities: ["hooks-v1"] };
  const row = (access: typeof owner) => directory(access).flatMap((page) => page.rows).find((item) => item.key === "hooks");
  assert.equal(row(owner)?.href, "/hooks");
  assert.equal(settingsResults(directory(owner), "prettier")[0]?.rows[0]?.href, "/hooks");
  assert.equal(row({ ...owner, capabilities: [] }), undefined, "an older computer has no Hooks row");
  assert.equal(row({ ...owner, owner: false }), undefined, "a member has no Hooks row");
  assert.equal(allowsRoute(owner, "hooks"), true);

  const market = (showHooks: boolean) => marketCategories({ showBots: true, canPlugins: true, showRecipes: true, showHooks }).more.map((item) => item.id);
  assert.deepEqual(market(true), ["hooks", "recipes"]);
  assert.deepEqual(market(false), ["recipes"]);
});

test("the hook calls go to the computer Settings is for, and an older one is told to update", () => {
  const context = { primaryId: "primary", settingsHostId: "selected", poolIds: ["primary", "selected"] };
  for (const method of [...HOOK_METHODS, ...HOOK_MARKET_METHODS]) {
    assert.equal(SETTINGS_HOST_METHODS.has(method), true, method);
    assert.deepEqual(routeMobileCall(method, ["x"], context), { kind: "single", hostId: "selected", args: ["x"] }, method);
  }
  // The Link guard refuses a hook call to a computer without the capability, with the Update words.
  const link = readFileSync(new URL("../src/state/link.ts", import.meta.url), "utf8");
  assert.match(link, /HOOK_METHODS\.has\(method\) && !caps\?\.includes\("hooks-v1"\)/);
  assert.match(link, /HOOK_MARKET_METHODS\.has\(method\) && !caps\?\.includes\("hooks-market-v1"\)/);
});

test("a hook's bots are the computer's own ids, all bots only for the owner", () => {
  const parts = { meta: { serverId: "s", capabilities: ["hooks-v1"] }, bots: [{ id: "b1", name: "Ana" }, { id: "rh~other~b9", name: "Far", hostId: "other" }] } as never;
  const all = installBotSelection("s", parts, { host: "s", item: "hook", bots: "all" }, "hook", "hooks-v1");
  assert.equal(all.bots, "all");
  assert.deepEqual(all.available.map((row) => row.id), ["b1"]);
  const some = installBotSelection("s", parts, { host: "s", item: "hook", bots: ["b1"] }, "hook", "hooks-v1");
  assert.deepEqual(some.bots, ["b1"]);
  const older = installBotSelection("s", { ...(parts as object), meta: { serverId: "s", capabilities: [] } } as never, { host: "s", item: "hook", bots: "all" }, "hook", "hooks-v1");
  assert.equal(older.supported, false);
});

test("the demo computer keeps hooks in memory, never runs one, and is the owner's only", async () => {
  const backend = new MockBackend();
  const owner = { principal: { kind: "owner" } };
  assert.ok(backend.capabilities.includes("hooks-v1") && backend.capabilities.includes("hooks-market-v1"));
  const { hooks, events } = await backend.call("hooks.list", [], owner);
  assert.equal(hooks.length, 3);
  assert.ok(events.includes("preToolUse"));
  const rev = backend.state.hooks.revision;
  const made = await backend.call("hooks.create", [hookInput(newDraft(starterById("tests-pass")))], owner);
  assert.ok(backend.state.hooks.revision > rev, "a save bumps the revision the phone watches");
  const result = await backend.call("hooks.test", [made.id], owner);
  assert.match(result.note, /doesn't run commands/);
  assert.equal(result.result.decision, "block");
  const { runs } = await backend.call("hooks.runs", [made.id], owner);
  assert.equal(runs[0].trigger, "test");
  const updated = await backend.call("hooks.update", [made.id, { event: "postToolUse", conditions: { tools: ["edit"] } }], owner);
  assert.deepEqual(updated.conditions, { tools: ["edit"] });
  await assert.rejects(backend.call("hooks.update", [made.id, { event: "agentStop" }], owner), /only apply to tool events/);
  await backend.call("hooks.remove", [made.id], owner);
  assert.equal((await backend.call("hooks.list", [], owner)).hooks.length, 3);
  await assert.rejects(backend.call("hooks.list", [], { principal: { kind: "member", memberId: "m1" } }), /Only the owner/);

  const { hooks: listed } = await backend.call("market.catalog", [], owner);
  const preview = await backend.call("market.hookPreview", [listed[0].id], owner);
  assert.match(preview.hook.command, /prettier/);
  const installed = await backend.call("market.hookInstall", [preview.token, { bots: ["b1"] }], owner);
  assert.deepEqual(installed.bots, ["b1"]);
  await assert.rejects(backend.call("market.hookInstall", [preview.token, {}], owner), /review again/);
  assert.equal((await backend.call("market.catalog", [], owner)).hooks[0].installed.length, 1);
});

test("an older demo computer has no hooks", async () => {
  const was = process.env.BOTKINS_DEV_HOOKS;
  process.env.BOTKINS_DEV_HOOKS = "off";
  try {
    const backend = new MockBackend();
    assert.equal(backend.capabilities.some((cap: string) => cap.startsWith("hooks")), false);
    await assert.rejects(backend.call("hooks.list", [], { principal: { kind: "owner" } }), /doesn't do hooks/);
    assert.equal((await backend.call("market.catalog", [], {})).hooks, undefined);
  } finally {
    if (was === undefined) delete process.env.BOTKINS_DEV_HOOKS;
    else process.env.BOTKINS_DEV_HOOKS = was;
  }
});

// ---- The pages, mounted with stand-ins for native views and the Link.

// Page draws its footer (where Save and Test float), so a test can reach them.
const Page = ({ children, footer }: { children?: unknown; footer?: unknown }) => el("Page", null, children as never, footer as never);
const ui = new Proxy({}, { get: (_t, name: string) => (name === "Page" ? Page : name === "useTheme" ? () => ({ colors: {}, type: { mono: {} }, control: {} }) : name === "space" ? { xs: 1, sm: 2, md: 3, lg: 4, xl: 5 } : name === "radius" ? { md: 1, lg: 2, pill: 9 } : name === "brand" ? {} : name) });
const native = { View: "View", ScrollView: "ScrollView", Alert: { alert: () => {} } };

function loadList(state: Record<string, unknown>, calls: unknown[][], pushed: unknown[]) {
  return phoneModule("../src/features/hooks/Hooks", {
    "lucide-react-native": new Proxy({}, { get: () => "Icon" }),
    "react-native": native,
    "expo-router": { router: { push: (to: unknown) => pushed.push(to) }, Stack: { Screen: "StackScreen" } },
    "@/ui": ui,
    "@/state/link": { api: { "hooks.setEnabled": async (...args: unknown[]) => (calls.push(["hooks.setEnabled", ...args]), hook({ enabled: args[1] as boolean })) }, attempt: async (work: Promise<unknown>) => work },
    "@/state/time": { ago: () => "5m" },
    "./data": { useHooks: () => state, useHostName: () => "Studio", useHookBots: () => ({ name: (id: string) => (id === "b1" ? "Ana" : undefined) }), keepHook: () => {}, loadHooks: async () => {} },
    "./parts": { OutcomeBadge: "OutcomeBadge" },
  });
}

const textOf = (root: { findAll: (fn: (node: { type: unknown }) => boolean) => { props: { children?: unknown; title?: string; subtitle?: string; text?: string } }[] }) =>
  root.findAll(() => true).flatMap((node) => [node.props.title, node.props.subtitle, node.props.text, typeof node.props.children === "string" ? node.props.children : ""]).filter(Boolean).join("\n");

test("the Hooks list shows each hook, its switch and its last run, and starters when empty", async () => {
  const calls: unknown[][] = [];
  const pushed: unknown[] = [];
  const run = { id: "r", hookId: "h1", revision: "r1", event: "postToolUse" as const, trigger: "event" as const, started: 0, ms: 10, outcome: "failed" as const };
  const { default: Hooks } = loadList({ gate: "open", online: true, hooks: [hook({ lastRun: run, runCount: 1 }), hook({ id: "h2", name: "Stop", event: "agentStop", conditions: undefined, bots: ["b1"], enabled: false })] }, calls, pushed);
  const page = await mount(el(Hooks));
  const rows = page.root.root.findAll((node) => node.type === "Row");
  assert.deepEqual(rows.map((row) => row.props.title), ["Format", "Stop"]);
  assert.equal(rows[0].props.subtitle, "After a tool runs · tools edit · files *.ts\nAll bots");
  assert.equal(rows[1].props.subtitle, "Bot finishes\nAna");
  assert.equal(rows[1].props.value, "Not run yet");
  assert.equal(rows[1].props.toggled, false);
  const last = await mount(rows[0].props.trailing);
  assert.equal(last.root.root.findAll((node) => node.type === "OutcomeBadge")[0].props.outcome, "failed");
  await last.unmount();
  await act(async () => rows[1].props.onToggle(true));
  assert.deepEqual(calls, [["hooks.setEnabled", "h2", true]]);
  rows[0].props.onPress();
  assert.deepEqual(pushed, [{ pathname: "/hooks/[id]", params: { id: "h1" } }]);
  await page.unmount();

  const empty = loadList({ gate: "open", online: true, hooks: [] }, [], pushed).default;
  const blank = await mount(el(empty));
  const text = textOf(blank.root.root as never);
  assert.match(text, /No hooks yet/);
  for (const starter of HOOK_STARTERS) assert.match(text, new RegExp(starter.name));
  await blank.unmount();

  for (const [gate, words] of [["update", /Update the app on Studio/], ["member", /Only the owner/]] as const) {
    const { default: Gated } = loadList({ gate, online: true }, [], []);
    const shown = await mount(el(Gated));
    assert.match(textOf(shown.root.root as never), words);
    assert.equal(shown.root.root.findAll((node) => node.type === "Row").length, 0);
    await shown.unmount();
  }
});

test("the editor hides conditions for other events, tests the saved hook and confirms Delete", async () => {
  const calls: unknown[][] = [];
  const alerts: { title: string; buttons: { text: string; style?: string; onPress?: () => void }[] }[] = [];
  let finished = 0;
  const saved = hook({ runCount: 1 });
  const { default: HookPage } = phoneModule("../src/features/hooks/HookEditor", {
    "lucide-react-native": new Proxy({}, { get: () => "Icon" }),
    "react-native": { ...native, Alert: { alert: (title: string, _text: string, buttons: never) => alerts.push({ title, buttons }) } },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ bottom: 0 }) },
    "expo-router": { router: { back: () => {}, setParams: () => {} }, useLocalSearchParams: () => ({ id: "h1" }) },
    "@/ui": ui,
    "@/ui/useDraftExit": { useDraftExit: () => ({ finish: () => finished++ }) },
    "@/features/settings/InstallBotsPicker": { InstallBotsPicker: "InstallBotsPicker" },
    "@/state/link": {
      api: {
        "hooks.runs": async () => ({ runs: [{ id: "r", hookId: "h1", revision: "r1", event: "postToolUse", trigger: "test", started: 0, ms: 10, outcome: "ok" }] }),
        "hooks.test": async (id: string) => (calls.push(["hooks.test", id]), { outcome: "ok", ms: 12 }),
        "hooks.remove": async (id: string) => (calls.push(["hooks.remove", id]), { removed: id }),
      },
    },
    "./data": { useHooks: () => ({ gate: "open", hooks: [saved], events: undefined, revision: 1 }), useHostName: () => "Studio", useHookBots: () => ({ current: () => true }), keepHook: () => {}, dropHook: () => {} },
    "./Hooks": { HooksUnavailable: "HooksUnavailable" },
    "./parts": { RunRow: "RunRow", TestResult: "TestResult" },
  });
  const page = await mount(el(HookPage));
  const find = (type: string) => page.root.root.findAll((node) => node.type === type);
  const field = (label: string) => find("Field").find((node) => node.props.label === label);
  assert.equal(field("Command")?.props.value, saved.command);
  assert.equal(field("Command")?.props.mono, true);
  assert.ok(field("Tools") && field("Files"), "a tool event shows tools and files");
  assert.equal(find("RunRow").length, 1, "History lists the runs");
  // The event in use says what it is. Opening it lists the others, each with its about text.
  const when = () => find("Row").find((row) => row.props.title === "When it runs");
  assert.equal(when()?.props.value, "After a tool runs");
  const about = HOOK_EVENT_INFO.find((info) => info.id === "postToolUse")!.about;
  assert.ok(textOf(page.root.root as never).includes(about));
  assert.equal(find("Row").some((row) => row.props.title === "Bot finishes"), false);
  await act(async () => when()!.props.onPress());
  const finishes = find("Row").find((row) => row.props.title === "Bot finishes");
  assert.match(finishes?.props.subtitle ?? "", /\w/);
  await act(async () => finishes!.props.onPress());
  assert.equal(when()?.props.value, "Bot finishes", "choosing one closes the list");
  assert.equal(field("Tools"), undefined, "a non-tool event has no conditions");
  assert.equal(find("Label").some((label) => label.props.children === "Only when"), false, "and no empty section for them");

  const test = find("Button").find((button) => button.props.icon === "Icon" && /Test/.test(button.props.title));
  await act(async () => test!.props.onPress());
  assert.deepEqual(calls, [["hooks.test", "h1"]]);
  assert.equal(find("TestResult")[0].props.result.outcome, "ok");

  const remove = find("Row").find((row) => row.props.title === "Delete hook");
  remove!.props.onPress();
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].title, /Delete “Format”\?/);
  assert.deepEqual(alerts[0].buttons.map((button) => button.text), ["Cancel", "Delete hook"]);
  assert.equal(calls.length, 1, "nothing is removed before the person agrees");
  await act(async () => alerts[0].buttons[1].onPress!());
  assert.deepEqual(calls[1], ["hooks.remove", "h1"]);
  assert.equal(finished, 1);
  await page.unmount();
});

test("the Market review shows the whole command, then installs the reviewed token for the chosen bots", async () => {
  const model = await import("../src/features/hooks/model");
  const calls: unknown[][] = [];
  const toasts: string[] = [];
  let back = 0;
  const command = "line one\n" + "x".repeat(600) + "\nline three";
  const preview = {
    id: "format@acme", kind: "hook", name: "Format TypeScript", version: "1.0.0", summary: "Prettier after edits.", marketplace: "acme", marketplaceName: "Acme", commit: "abcdef1234",
    hook: { name: "Format TypeScript", event: "postToolUse", command, conditions: { tools: ["edit"], files: ["*.ts"] }, timeoutSec: 20 },
    commandLimit: 4000, token: "00000000-0000-4000-8000-000000000000",
  };
  let bots: "all" | string[] = "all";
  const Sheet = ({ children, footer }: { children?: unknown; footer?: unknown }) => el("Sheet", null, children as never, footer as never);
  const { MarketHookReview } = phoneModule("../src/features/market/MarketHooks", {
    "lucide-react-native": new Proxy({}, { get: () => "Icon" }),
    "react-native": native,
    "expo-router": { router: { back: () => back++, push: () => {} }, useLocalSearchParams: () => ({ id: "format@acme" }) },
    "@/ui": new Proxy({}, { get: (_t, name: string) => (name === "Sheet" ? Sheet : (ui as Record<string, unknown>)[name]) }),
    "@/features/hooks/data": { useHostName: () => "Studio", useHookBots: (value: "all" | string[], set: (next: "all" | string[]) => void) => ((bots = value), { bots: value, current: () => true, choose: set }) },
    "@/features/hooks/Hooks": { HooksUnavailable: "HooksUnavailable" },
    "@/features/hooks/model": model,
    "@/features/hooks/parts": { CommandBlock: "CommandBlock" },
    "@/features/settings/InstallBotsPicker": { InstallBotsPicker: "InstallBotsPicker" },
    "@/state/hooks": { useHostCapability: () => true, useHostMember: () => false, useOnline: () => true },
    "@/state/link": {
      api: {
        "market.hookPreview": async (id: string) => (calls.push(["market.hookPreview", id]), preview),
        "market.hookInstall": async (...args: unknown[]) => (calls.push(["market.hookInstall", ...args]), hook({ name: "Format TypeScript" })),
      },
    },
    "@/state/store": { showToast: (text: string) => toasts.push(text), useApp: () => "host" },
    "@/state/unified": { installHost: () => "host" },
    "./parts": { SearchField: "SearchField" },
  });
  const page = await mount(el(MarketHookReview));
  await act(async () => {});
  const find = (type: string) => page.root.root.findAll((node) => node.type === type);
  assert.deepEqual(calls, [["market.hookPreview", "format@acme"]]);
  assert.equal(find("CommandBlock")[0].props.command, command, "the command is shown whole, never cut");
  const facts = Object.fromEntries(find("Row").map((row) => [row.props.title, row.props.value]));
  assert.equal(facts.Runs, "After a tool runs");
  assert.equal(facts["Only when"], "tools edit · files *.ts");
  assert.equal(facts["Time limit"], "20 s");
  assert.equal(find("InstallBotsPicker").length, 1);
  await act(async () => find("InstallBotsPicker")[0].props.selection.choose(["b1"]));
  assert.deepEqual(bots, ["b1"]);
  const install = find("Button").find((button) => /Install/.test(button.props.title));
  await act(async () => install!.props.onPress());
  assert.deepEqual(calls[1], ["market.hookInstall", preview.token, { bots: ["b1"] }]);
  assert.equal(back, 1);
  assert.match(toasts[0], /Installed Format TypeScript/);
  await page.unmount();

  // A member sees no review and nothing is asked of the computer.
  const memberCalls: unknown[] = [];
  const { MarketHookReview: MemberReview } = phoneModule("../src/features/market/MarketHooks", {
    "lucide-react-native": new Proxy({}, { get: () => "Icon" }),
    "react-native": native,
    "expo-router": { router: { back: () => {}, push: () => {} }, useLocalSearchParams: () => ({ id: "format@acme" }) },
    "@/ui": new Proxy({}, { get: (_t, name: string) => (name === "Sheet" ? Sheet : (ui as Record<string, unknown>)[name]) }),
    "@/features/hooks/data": { useHostName: () => "Studio", useHookBots: () => ({}) },
    "@/features/hooks/Hooks": { HooksUnavailable: "HooksUnavailable" },
    "@/features/hooks/model": model,
    "@/features/hooks/parts": { CommandBlock: "CommandBlock" },
    "@/features/settings/InstallBotsPicker": { InstallBotsPicker: "InstallBotsPicker" },
    "@/state/hooks": { useHostCapability: () => true, useHostMember: () => true, useOnline: () => true },
    "@/state/link": { api: { "market.hookPreview": async () => memberCalls.push(1) } },
    "@/state/store": { showToast: () => {}, useApp: () => "host" },
    "@/state/unified": { installHost: () => "host" },
    "./parts": { SearchField: "SearchField" },
  });
  const member = await mount(el(MemberReview));
  await act(async () => {});
  assert.equal(member.root.root.findAll((node) => node.type === "HooksUnavailable")[0].props.gate, "member");
  assert.equal(memberCalls.length, 0);
  await member.unmount();
});
